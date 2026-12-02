# packages/shared/src/agent-domain

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Protocol-neutral, V2-semantic domain types, ports, and pure `AcpEntityStore` state machine exposed through the `@lody/shared/agent-domain` subpath.

## Boundary and type invariants

- Never import `@agentclientprotocol/sdk`, `@agentclientprotocol/sdk/*`, `acp-extension-core`, or Node-only APIs inside `agent-domain/`. Keep exports curated in `index.ts` (no `export *`) and never re-export `agent-domain/` from the root `@lody/shared` barrel.
- Enforce structural invariants in types: use branded `AgentWireSessionId` (`asAgentWireSessionId`) for wire session identifiers and discriminated unions for `SessionScope` (`root | child`), `DomainConfigOption` (`boolean | select`), `SessionActivitySnapshot` (`stopReason`/`error` only when `idle`), and `TerminalOutputChunkPayload` (`base64 | text_delta | snapshot`).

## `AcpEntityStore` runtime invariants

TypeScript cannot enforce the following reducer invariants; preserve every one across edits:

- **Clear vs keep vs overwrite**: normal clearable fields use `T | null | undefined` (`null` clears, `undefined` keeps, value overwrites); arbitrary JSON payloads (`rawInput`, `rawOutput`) use optional `Patch<unknown>` (`{ set }` overwrites, `null` clears, `undefined` keeps). Top-level `_meta` merges replace per top-level key (`ai.lody/*`) without deep-merging sibling keys.
- **Replay reset vs omit**: on `message_update`, `content: []` resets accumulated message content before applying replay chunks; omitting `content` preserves existing content.
- **Order-independent prompt echo suppression**: `registerLocalPromptEcho` suppresses exactly one matching agent echo regardless of whether the echo arrives before or after registration.
- **Bare completion diff retention**: a `tool_call_update` that transitions to a terminal status without `content` or `locations` retains previously accumulated diff/content evidence instead of clearing it.
- **Bidirectional `terminal <-> tool_call` linking**: `terminal_output` / `terminal_exit` and tool-call terminal attachments maintain reciprocal ownership links resolved through `findOwningToolCall`.
- **Streaming UTF-8 terminal decoding**: `base64` terminal chunks buffer incomplete trailing multi-byte UTF-8 sequences per terminal until the next chunk, flush on `terminal_exit` or `resetSessionForReplay`, and cap retained output with UTF-8-safe tail truncation from `../acp/tool-call-history.ts`.
- **Recursive replay reset and private cursor index**: `resetSessionForReplay` recursively purges descendant child sessions and removes every `cursorId` entry belonging to the reset session or removed descendants. Resolve fork cursors exclusively through `resolveForkCursorId()`; never read the private `Symbol`-keyed index directly.
