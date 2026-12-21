# Shared contracts

`CLAUDE.md` symlinks here. Edit `AGENTS.md` only.

Discover archive/restore/delete from one ready Repo snapshot, never UI caches.
Archive uses `collectSessionArchiveTargets`; restore/delete keep direct containment.
Keep Flock, `listDoc`, and `resolveSessionOperationTargetsFromMetas` in parity;
use `readRepoArchiveTreeTargets` only for immediate no-dialog archive reuse (never post-modal
or UI-cache snapshots), and restrict `readWarmArchiveTreeTargets` to status-view/undo flows.
Exact deletion bypasses discovery: [relations](../../specs/session-relations.md),
[parent/unread contracts](src/AGENTS.md#session-relations-and-unread).

Import snapshot compression only through `@lody/shared/streams-snapshot-codec`. Keep Node compression out of the shared root for Convex isolates.

[Peer leases](../../.agents/docs/meta-peer-lease.md) require one writer per room and peer. Reuse only after exclusive handoff and verified history. Otherwise mint a fresh ID.

Meta/Flock catch-up keeps replica-bound checkpoints and merges into the live replica.
[Streams catch-up](../../.agents/docs/workspace-catalog-durability.md#streams-catch-up)
explains size selection and cursor-only timeout recovery.

Every workspace-owned Loro Streams stream ID must start with `{workspaceId}:` before any
feature discriminator; before adding or changing stream IDs, buckets, or token scopes,
read [Loro Streams UserSpace](../../.agents/docs/loro-streams-user-space.md).

Cloud auth callbacks reject credential failures; undefined permits anonymous transport requests.

## Session history

- History tolerates unknown string item types without rewriting or blocking unrelated writes.
  Keep known-type guards and input parsing; test: `tests/session-doc-forward-compat.test.ts`.
- `createSessionMirror` owns a local replica's history through one `HistoryWriter`, including
  legacy callbacks. No raw history writes or second writer; read flags never change ownership.
  Replica-less native documents: [session-data scope](src/session-data/AGENTS.md).
- Writer and Loro reader id lookups (`locate`, every copy for `updateCopies`, progress
  cards, `readTurn`) use the per-document index in `history-id-index.ts`. One scan
  builds it and synchronous Loro events keep it exact; it answers nothing inside a
  pending transaction, and callers verify each position against its row. Never add a
  per-write scan of the whole list: at 50,000 turns one costs about 130 ms, five times
  that on a snapshot-loaded replica.
- Validate new turns and changed known fields/items before applying a command, never
  unchanged history. Invalid commands preserve the old values and throw content-free
  diagnostics; they must not leave partial history writes. Keep stored unknown fields
  and unchanged opaque items; do not sanitize/rewrite a whole stored document.
- New inputs use the shared message parsers. Known protocol extension dictionaries
  retain JSON data, not arbitrary JS objects. Storage layout is an insertion policy in
  `schema.ts`: new metadata strings stay primitive and `LoroText` is declared only for
  streaming fields, at every nesting level. Stored values keep their representation and
  opening never rewrites them.

- Parser coverage must include nested discriminators (`system_notice.name`) and
  correlated metadata, not just item `type`. Fork regression tests must cross the
  actual SessionDocument/HistoryWriter boundary; a mock updateHistory cannot prove it.
- Copying stored history uses a writer-captured snapshot, never a caller-supplied "trusted"
  array. Preserve unchanged opaque content; parse authored changes and new notices. Prepend
  copies without replacing target initialization containers; reject colliding ids. Rollback
  captures only the changed range, retains untouched/later rows, and rejects row identity/order
  edits in that range, except pending-to-seen on newly inserted user rows.
  External ACP imports remain new input.
- Session data ports (`src/session-data`): UI/CLI business depends on `SessionData`
  (set/clear and shared validation), never a second writer. Invariants: [session-data scope](src/session-data/AGENTS.md).
- Tool fields other than type/toolCallId are independent
  edits: derive their parsers from the tool message schema and validate changed fields,
  not untouched stored payloads. Content-list edits retain unchanged blocks and parse
  authored blocks; tool identity changes still use the complete item parser.
- Normalize legacy built-in CLI selectors on new history input only. Independent stored
  input-config metadata edits validate changed fields, not untouched historical values.
- ACP tool blocks and locations are explicit JSON extension boundaries. Unknown block
  types must not bypass validation of malformed known variants. Preserve declared `_meta`
  and extension keys; closed execution configuration still selects declared fields.
- Steer provenance is a declared history input-config field, not an unknown extension.
  Both new writes and read normalization must retain it for edit-and-resend checks.
- Scalar/fileDiff writes read and diff only the requested field, never the turn's items.
  Writer input parsers derive from schema definitions with all refinements retained;
  never mutate the original RPC schemas. Parsing filters and validates in one pass.
  `readStored` returns detached JSON for hashing, not stored-copy provenance. Keep `capture`
  protection for callers that can author copies from an old snapshot.
- Streaming/mixed writes use indexed `updateTail`/`updateEntry`, with child output windows;
  snapshot/progress never reads transcripts. Preserve ownership/ids, preflight all writes,
  invalidate stale indexes. Full-history updates: structural commands or unwindowable storage.
- Permission responses inspect request metadata and materialize only the matching turn;
  a supplied turn id restricts lookup to that turn. Preserve legacy JSON metadata on lookup.
- Mirror's text-event optimization ships upstream in pinned `loro-mirror`; no local patch
  exists and no storage schema or write validation depends on it.
- Subagent events must preserve run identity and root ownership.
- External host inputs carry `kind: "external"` `author` metadata on queue and history rows.
- `src/session-agent-switch.ts` is the sole authority for agent identity comparison and switch boundaries (hydrated `agent_switched` notices and unhydrated `agent-switched:<turnId>` rows); `replay-prompt-builder.ts` produces bounded cross-provider replays (stripping thoughts and raw tool output without prose secret redaction), automatically downgrades `resume` replay when history crosses an `agent_switched` boundary, and `sessionAgentSwitch` in `MachineMeta.protocolCapabilities` gates per-turn `agentConfigId`.

Missing-history acknowledgements are exact-ID receipts; only the serialized host watcher adds them. `isMissingHistoryUserTurn`
reads the retained map and legacy scalar; new activation must not clear old acknowledgements.

Stopped queue rows retain paused drafts; explicit resends use new input identities.

## Machine protocol negotiation

- Sorbet management uses local RPC, owner-verified E2EE in encrypted workspaces, or the closed `machine/sorbet-control` allowlist in ordinary shared workspaces. Never forward arbitrary methods or credential values.

- Ask Question consumers must preserve Core note/replacement semantics and validate
  associations per the [notes contract](../../specs/ask-question-answer-notes.md).

- Independent Plan configuration uses Core's boolean `plan_mode`, including static
  capabilities, semantic dispatch, and UI toggles. Preserve `collaboration_mode`
  default/plan only for agents that advertise the legacy option; planning must not
  change permission policy.

- Session automation readers require `sessionAutomations` locally or `remoteAutomationControl` remotely; unsupported machines expose no controls, polling or connection warning.
- Before changing Code Collab diff methods or generation rows, read the
  [file-index contracts](src/AGENTS.md#code-collab).
- Daemon workflows gate on `MachineMeta.protocolCapabilities`, never CLI version.
  Missing means unsupported. Full-message schedules require v3 and `messageVersion: 1`;
  explicit per-schedule `definition.mcpServerIds` requires v4; nested `definition.agent.agentRole`
  requires v5 (frozen at save, mutually exclusive with `message`); on-demand AI title
  regeneration (`session/generate-title`) requires `sessionTitleRegeneration >= 1` and
  uses E2EE policy `{ lane: 'write', scope: 'session' }`.
- An ACP capability entry may carry the agent's advertised `authMethods`; absence means no probe
  has asked, and an empty list records that the agent advertises none. The same list is returned
  by a capability refresh. `methodId` on an authenticate `start` request is negotiated by
  `acpAuthenticationMethodSelection`, because the strict request schema rejects an unknown field
  on older daemons.
- ACP `cacheVersion` gates freshness, not readability. Preserve understood fields across
  versions and runtime-override matching; omit known-incompatible fields. Pre-v11 commands
  can contain project data: Machine Flock owns probe previews, Sessions own actual lists.
- Machine Flock retains complete `acpCapability` rows for older readers. Same-source
  option structures retain their stored current values; session selections live in Sessions.
  Per-model option rows may share a same-source shape across different current values.
  Degraded capability entries (empty core select or empty builtin catalog) are never written
  over healthy rows and read back as `degraded`/stale; an empty same-source observation is
  rejected unless its launch identity changed. Raw observations require a non-empty model
  selector; stored shapes may be empty only without an empty core select. Quota deduplication compares reset jitter with the persisted baseline, never the last notification.
- Quota: share `src/subscription-quota.ts`; key `agentConfigId + limitId`.
  Bound Providers ignore legacy; delete scoped rows.

## Session goal control

- A goal action's transport follows what it does, not what the agent is. Status-only
  actions (`pause`, `clear`) use the `_lody/session/goal` request and must reach a
  goal whose prompt is still open; actions that start work (`set`, `resume`) run
  inside a Lody-owned prompt carrying `_meta.lody.goalControl`, because every unit of
  agent work needs a conversation entry to be attributed to. Never start goal work
  from the request path.
- Offer only the actions the runtime advertised in its ACP capability, never a
  provider name check. A goal turn carries no run configuration, so resuming cannot
  change model or mode. Behavior: [goal control Spec](../../specs/session-goal-control.md).

## Workspace MCP / Roles

Before changing MCP/Role catalogs, their UI consumers, per-turn selection, Role
creation/dispatch or authentication, read the [source contracts](src/AGENTS.md#workspace-mcp--roles).

Presence: E2EE requires UUID session IDs and bounded plaintext allowlists on publish/receive;
ordinary behavior stays unchanged. [Contract](../../.agents/docs/cli-lib-loro-presence.md).

Encrypted attachment manifests contain secret per-file keys and belong only in protected conversation content or local recovery receipts. Relay requests use opaque metadata and attachment-only grants; never publish a manifest or key in a URL. Format and recovery rationale: [attachment decision](../../.agents/notes/implemented/architecture/2026-10-28-encrypted-attachments.md).

Native `local_attachment` inputs require exact submission scope and explicit inheritance. Never backfill or silently discard them. [Contract](../../.agents/docs/cli-lib-session-files.md#native-local-references).

Shortcut sync preserves handled token/auth causes through SDK refresh, rather than producing new generic exceptions; [diagnostic ownership](../../.agents/notes/implemented/bug-fix/2026-11-17-shortcut-token-retry-diagnostics.md) remains with the client operation.

Session visibility rules live in `session-visibility.ts`; the renderer and Electron main share them.
