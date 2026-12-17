# Lody Memory

Status: draft
Translation: current

[中文](lody-memory.zh.md)

## Scenario and decision

Users want Bots and Agent Roles to retain durable, inspectable knowledge across
sessions without editing per-harness global files or committing personal memory
into project repositories. Lody Memory adds a first-party, Markdown
filesystem-backed memory repository (`providerId: 'lody-memory'`) alongside the
existing memory providers in [Agent Role memory providers](agent-role-memory.md).

Lody Memory replaces a Bot's separate `tone` and `instructions` fields with
`SOUL.md` stored at the root of the Bot's memory repository, paired with
`MEMORY.md` as the entry-point index.

## Essential guarantees

- **Single mount per Bot or Agent Role**: each Bot and each Agent Role machine
  target holds at most one `MemoryBinding` (`{ providerId, memoryId }`). Sharing
  memory across Bots or Agent Roles points them at the same `memoryId` (sharing
  `SOUL.md`, `MEMORY.md`, and all repository files).
- **Scoped agent access via built-in MCP**: sessions bound to a Lody Memory
  repository access it through six built-in `lody_memory_*` tools (`list`,
  `read`, `search`, `write`, `move`, `delete`) with no repository-selector
  parameter. Search and file operations apply strictly to the session's bound
  repository.
- **Writable by default; isolated cross-member requests**: normal Bot sessions
  (primary, specialist, trigger, channel, and workspace-shared member sessions)
  and bound Agent Role sessions can read and write their bound repository
  directly. Cross-member `collab_request` executions stay on their existing
  read-only tool set with no memory binding and no `lody_memory_*` tools.
- **Data-only prompt framing**: `MEMORY.md` is injected into the session prompt
  as bounded, escaped data rather than trusted instructions.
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

- **Implemented in Phase 0**:
  - Explicit `undefined` override stripping and cleared `memory` overrides for
    background Bot turns in
    [`bot-turn-enqueue.ts`](../apps/cli/src/bot/bot-turn-enqueue.ts),
    [`bot-collab-request-service.ts`](../apps/cli/src/bot/bot-collab-request-service.ts),
    [`card-actions.ts`](../apps/cli/src/automations/connectors/card-actions.ts),
    [`connection-runtime.ts`](../apps/cli/src/automations/connectors/connection-runtime.ts),
    and [`service.ts`](../apps/cli/src/automations/connectors/service.ts).
  - Cloned spawn environment and memory variable clearing in
    [`memory-providers.ts`](../apps/cli/src/lib/memory-providers.ts) and
    [`session.ts`](../apps/cli/src/session/session.ts).
  - Unconditional `memories` exclusion in
    [`file-preview-path-policy.ts`](../packages/shared/src/node/file-preview-path-policy.ts).
- **Planned (subsequent phases)**: shared `memory-repo` schema and RPC,
  `cloudMemory` platform capability and port, local backend, built-in
  `lody_memory_*` MCP tools, `SOUL.md` migration, and Settings/Bot UI.
