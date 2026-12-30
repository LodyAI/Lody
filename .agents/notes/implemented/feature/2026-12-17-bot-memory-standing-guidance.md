# Standing guidance and lifecycle boundaries for Bot Lody Memory

Status: implemented
Translation: current

[中文](2026-12-17-bot-memory-standing-guidance.zh.md)

## Abstract

When Lody Memory is mounted on a Bot, models rarely record durable notes without explicit guidance, whereas retiring a resident ACP session on every `SOUL.md` or `MEMORY.md` edit invalidates LLM prompt caches. On 2026-12-17 the product owner (`Leeeon233`) approved four adjustments: add one sentence of standing memory guidance per Bot prompt surface when memory is mounted, freeze the bootstrapped `SOUL.md`/`MEMORY.md` snapshot for the lifetime of a resident ACP session (retiring only when the binding itself changes), scope Lody Memory strictly to Bots (removing ordinary `AgentRole` bindings), and grant owner-approved `collab_request` turns read-only access to the target Bot's Lody Memory.

## Decision

- **Standing guidance, one sentence per surface (owner-approved 2026-12-17, exception to prompt-without-workflow).** In [`bot-system-prompt.ts`](../../../../apps/cli/src/bot/bot-system-prompt.ts), emit guidance inside `Mounted Memory` only when the Bot has a mounted Lody Memory repository (`hasMountedMemory`):
  - Writable Bot surfaces (`chat`, `trigger`, `channel`): `Record durable user preferences, facts, and decisions in dedicated Markdown files with lody_memory_* (no lody_help needed), keeping MEMORY.md a brief index and avoiding needless edits to it during an active session, and search or read those files whenever prior context helps.`
  - Read-only `collab_request` surface: `Use lody_memory_list, lody_memory_read, and lody_memory_search (read-only) alongside MEMORY.md to answer the colleague’s question without revealing unrelated private details.`
  - Deferred discovery in [`lody-mcp-server.ts`](../../../../apps/cli/src/mcp/lody-mcp-server.ts) advertises read/search/update for writable Bot sessions and read/search only for `collab_request`.
- **Concurrent edits.** Two Bots can read the same file before either writes. Omitting the revision allowed the second write to replace the first. The [Bot tools](../../../../apps/cli/src/mcp/memory-tools.ts) require `expectedRevision` on every mutation. Zero is the sole creation signal. Changes to an existing file use its observed positive revision and either replace or append content. Moves refuse occupied destinations because a source revision says nothing about the destination. [Tests](../../../../apps/cli/src/mcp/daemon-session-tools.test.ts) exercise conflicts against a local repository. Storage and administrative APIs keep their own contracts.
- **Frozen resident snapshot (prompt caching).** Removed the SHA-256 `memoryBootstrapFingerprint` check in `retireIfReconfigured` so edits to `SOUL.md` or `MEMORY.md` (including writes made by the Bot itself) never retire the resident ACP session or bust prefix caches. New sessions and resumes read the latest files, and switching or clearing the bound `MemoryBinding` still retires the session.
- **Bot-only scope.** Set `lody-memory` `scope` to `'bot'`, removed `RoleLodyMemoryList` and Role reverse-usage chips, dropped ordinary-session prompt bootstrap helpers, ignored stale `lody-memory` bindings on non-Bot sessions, and rejected `lody_memory_*` for `exposure === 'none'`. Ordinary Agent Roles continue using external providers (such as Nowledge Mem, EverMe, and PowerContext).
- **Read-only `collab_request` access.** Added `lody_memory_list`, `lody_memory_read`, and `lody_memory_search` to `COLLAB_REQUEST_ALLOWED_MCP_TOOLS` alongside existing read-only lookups (`lody_today`, `lody_session_history`), passed `SOUL.md` and `MEMORY.md`, and forwarded the verified Bot's `lody-memory` binding (ignoring explicit overrides and external providers). Write tools (`write`, `move`, `delete`) stay blocked at both MCP registration and daemon IPC.

## Supersession check

No earlier implemented note recorded standing memory guidance or mandated retiring resident ACP sessions on `SOUL.md`/`MEMORY.md` content edits. [Lody Memory spec](../../../../specs/lody-memory.md), [`apps/cli/src/bot/AGENTS.md`](../../../../apps/cli/src/bot/AGENTS.md), and [`apps/cli/src/memory/AGENTS.md`](../../../../apps/cli/src/memory/AGENTS.md) were updated in the same change.
