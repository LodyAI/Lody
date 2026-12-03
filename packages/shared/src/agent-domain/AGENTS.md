# packages/shared/src/agent-domain

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Protocol-neutral, V2-semantic domain types, flat capability ports, and pure `ForkCursorStore` exposed through the `@lody/shared/agent-domain` subpath.

## Boundary and type invariants

- Never import `@agentclientprotocol/sdk`, `@agentclientprotocol/sdk/*`, `acp-extension-core`, or Node-only APIs inside `agent-domain/`. Keep exports curated in `index.ts` (no `export *`) and never re-export `agent-domain/` from the root `@lody/shared` barrel.
- Enforce structural invariants in types: use branded `AgentWireSessionId` (`asAgentWireSessionId`) for wire session identifiers and discriminated unions for `SessionScope` (`root | child`), `DomainConfigOption` (`boolean | select`), `DomainMessageUpsertedEvent` (`assistant | session_message | user | thought`), and `SessionActivitySnapshot` (`stopReason` only when `idle`; `error` only when `idle` with `stopReason === 'error'`).
- `AgentSessionPorts.setConfigOption` returns `readonly DomainConfigOption[] | undefined` so an explicit `[]` replacement stays distinct from an omitted `undefined` fallback.

## Non-type runtime invariants

TypeScript cannot enforce the following invariants; preserve every one across edits:

- **Top-level `_meta` key replacement**: `applyMetaKeyPatch` replaces each defined top-level key whole (no deep merge), deletes keys set to `null`, preserves omitted keys, and clears the whole object when `incoming === null`.
- **V2-over-V1 extension precedence**: `readLodyExtensionMeta` always prefers reverse-DNS `ai.lody/<feature>` over legacy `_meta.lody.<legacyKey>`.
- **Recursive replay cursor purge and private index**: `resetSessionCursorsForReplay` recursively removes descendant child sessions from `parentBySession` and drops every cursor belonging to the reset session or removed descendants. Resolve fork cursors exclusively through `resolveForkCursorId()` (`turn` -> `message` -> `tool_call` -> direct forkable `cursorId`); never read the private `Symbol`-keyed index directly.
