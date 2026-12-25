# Lody Memory

Status: draft
Translation: current

[中文](lody-memory.zh.md)

## Scenario and decision

Users want Bots to retain durable, inspectable knowledge across sessions without
editing per-harness global files or committing personal memory into project
repositories. Lody Memory adds a first-party, Markdown filesystem-backed memory
repository (`providerId: 'lody-memory'`, `scope: 'bot'`) alongside the existing
Agent Role and global providers in
[Agent Role memory providers](agent-role-memory.md).

Lody Memory replaces a Bot's separate `tone` and `instructions` fields with
`SOUL.md` stored at the root of the Bot's memory repository, paired with
`MEMORY.md` as the entry-point index.

## Essential guarantees

- **Bot-only single mount**: Lody Memory is exclusive to Bots; ordinary Agent
  Role sessions do not mount it (they continue using external providers such as
  Nowledge Mem, EverMe, or PowerContext). Each Bot holds at most one
  `MemoryBinding` (`{ providerId, memoryId }`). Sharing memory across Bots
  points them at the same `memoryId` (sharing `SOUL.md`, `MEMORY.md`, and all
  repository files).
- **Scoped agent access via built-in MCP**: Bot sessions bound to a Lody Memory
  repository access it through six built-in `lody_memory_*` tools (`list`,
  `read`, `search`, `write`, `move`, `delete`) with no repository-selector
  parameter. Search and file operations apply strictly to the session's bound
  repository, and ordinary non-Bot sessions are rejected.
- **Writable by default; read-only cross-member requests**: normal Bot sessions
  (primary, specialist, trigger, channel, and workspace-shared member sessions)
  can read and write their bound repository directly. Owner-approved
  cross-member `collab_request` executions receive the verified target Bot's
  `SOUL.md`, `MEMORY.md`, and read-only `lody_memory_list` / `lody_memory_read`
  / `lody_memory_search` tools (matching `lody_today` and
  `lody_session_history`), while `write`, `move`, `delete`, explicit memory
  overrides, and external non-`lody-memory` bindings stay blocked.
- **Data-only framing and frozen session snapshot**: `MEMORY.md` is injected
  into the Bot system prompt as bounded, escaped data rather than trusted
  instructions, paired with one sentence of owner-approved standing guidance
  (see [bot memory standing guidance](../.agents/notes/implemented/feature/2026-12-17-bot-memory-standing-guidance.md)).
  The bootstrapped `SOUL.md` and `MEMORY.md` snapshot stays frozen for the
  lifetime of a resident ACP session so editing memory files does not invalidate
  LLM prompt caches; Lody retires a resident session only when the memory
  binding itself changes (new sessions and resumes read the latest files).
- **Local-first storage with automatic Git history**: default local builds store
  each repository at `<LODY_DATA_DIR>/memories/<memoryId>/` (with `memoryId`
  restricted to `/^[a-z0-9][a-z0-9._-]{0,63}$/` for cross-platform filenames) and
  initialize a Git repository with repository-scoped commit identity on
  creation. Lody serializes concurrent writes per repository, stages only the
  modified path(s), skips empty commits, and does not block writes on unrelated
  manual edits in the directory.
- **Structural path and process isolation**: relative paths cannot traverse
  outside the repository, access `.git`, or escape through symbolic links.
  `memories` is unconditionally blocked from remote file preview. Spawning an
  ACP session clones its environment, clears inherited provider memory variables
  (`NMEM_AGENT_ID`), and applies only the active binding. Daemon-enqueued
  background Bot turns drop inherited `memory` when cleared explicitly.
- **Optional cloud storage boundary**: cloud-backed repositories (`storage.kind
=== 'cloud'`) sync content files (excluding `.git/`) through a vendor-neutral
  storage port gated by the `cloudMemory` platform capability. Local open-source
  builds leave that port unset and issue no cloud requests. Repository metadata
  lives in the Workspace Flock at `['memoryRepo', memoryId]` so migrating
  between local and cloud storage preserves `memoryId` and existing bindings.

## Status and evidence

- **Implemented**:
  - **Isolation & safety**: explicit `undefined` override stripping in
    [`bot-turn-enqueue.ts`](../apps/cli/src/bot/bot-turn-enqueue.ts), cloned ACP
    spawn env and provider variable clearing in
    [`memory-providers.ts`](../apps/cli/src/lib/memory-providers.ts) and
    [`session.ts`](../apps/cli/src/session/session.ts), unconditional `memories`
    exclusion in
    [`file-preview-path-policy.ts`](../packages/shared/src/node/file-preview-path-policy.ts),
    and read-only Lody Memory forwarding (stripping external non-`lody-memory`
    bindings) for `collab_request` in
    [`bot-collab-request-service.ts`](../apps/cli/src/bot/bot-collab-request-service.ts).
  - **Contracts & cloud port seam**: vendor-neutral DTOs in
    [`memory-storage.ts`](../packages/cloud-api/src/memory-storage.ts),
    `cloudMemory` capability and `CloudPort.memoryStorage` (`null` in local and
    encrypted runtime compositions) in
    [`capabilities.ts`](../packages/platform/src/capabilities.ts) and
    [`cloud-port.ts`](../packages/platform/src/cloud-port.ts), shared
    [`memory-repo.ts`](../packages/shared/src/memory-repo.ts), `lody-memory`
    provider descriptor, Workspace Flock `memoryRepo` family, `memoryProviders`
    protocol version `5`, and `machine/memory-repo` RPC (`ownerOnly: true` in
    E2EE).
  - **Storage, service & MCP tools**: local Git-backed
    [`local-backend.ts`](../apps/cli/src/memory/local-backend.ts),
    [`service.ts`](../apps/cli/src/memory/service.ts),
    [`apps/cli/src/memory/AGENTS.md`](../apps/cli/src/memory/AGENTS.md), and the
    six `lody_memory_*` tools in
    [`memory-tools.ts`](../apps/cli/src/mcp/memory-tools.ts) (gated by
    `x-lody-mcp-memory` / `LODY_MCP_MEMORY`, rejected for ordinary sessions, and
    narrowed to read-only `list`/`read`/`search` for `collab_request` in
    [`bot-tools-policy.ts`](../apps/cli/src/bot/bot-tools-policy.ts) and
    [`daemon-session-tools.ts`](../apps/cli/src/mcp/daemon-session-tools.ts)).
  - **`SOUL.md` migration & prompt bootstrap**: single `memory?: MemoryBinding`
    replacing `tone`/`instructions` in
    [`workspace-bot.ts`](../packages/shared/src/workspace-bot.ts), layered
    `Identity` / `Soul` / `Mounted Memory` prompt construction (including
    `Soul`, `MEMORY.md`, and one-sentence standing guidance for mounted Bots,
    with a read-only variant for `collab_request`) in
    [`bot-system-prompt.ts`](../apps/cli/src/bot/bot-system-prompt.ts) and
    [`bot-catalog.ts`](../apps/cli/src/bot/bot-catalog.ts), and binding-only
    effective-memory retirement comparison in
    [`session-execution-service.ts`](../apps/cli/src/session/session-execution-service.ts)
    so resident sessions keep their prompt cache warm across file edits.
  - **UI**: [`use-memory-catalog.ts`](../packages/components/src/hooks/use-memory-catalog.ts),
    [`memory-repo-browser.tsx`](../packages/components/src/components/memory/memory-repo-browser.tsx),
    [`memory-binding-picker.tsx`](../packages/components/src/components/memory/memory-binding-picker.tsx),
    [`lody-memory-section.tsx`](../packages/components/src/components/settings/lody-memory-section.tsx),
    Bot `SOUL.md` forms, and the Bot side-panel Memory tab in
    [`bot-detail.tsx`](../packages/components/src/components/bot/bot-detail.tsx)
    (`RoleMemoryPicker` lists only external role-scoped providers).
  - **Local-first lifecycle polish**: local Git history (`listHistory`),
    non-destructive forward-commit restore (`revertCommit`, rejecting symlink
    blobs and preserving `MEMORY.md`), repository path lookup (`getRepoInfo`),
    owner-only permanent deletion (`deleteRepo`, removing validated local files
    before the Flock row), deferred MCP discovery sentence when `lody_memory_*`
    is enabled (read-only phrasing for `collab_request`), and `cloudMemory`
    hidden by default in `CloudPlatformProvider` until a private cloud storage
    adapter enables it.
- **Outside this repository / follow-up**: the concrete cloud storage adapter
  implementing `CloudMemoryStoragePort` and tenant/token management live in the
  private cloud composition; local open-source builds verify the port contract
  only against an in-memory fake. Scheduled memory consolidation templates and
  optional local read-through caching for cloud repositories remain future work.
