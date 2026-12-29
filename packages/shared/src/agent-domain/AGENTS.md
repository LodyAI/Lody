# packages/shared/src/agent-domain

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Protocol-neutral, V2-semantic domain types, flat capability ports, pure `ForkCursorStore`, and pure `AcpEntityStore` exposed through the `@lody/shared/agent-domain` subpath.

## Boundary and type invariants

- Never import `@agentclientprotocol/sdk`, `@agentclientprotocol/sdk/*`, `acp-extension-core`, or Node-only APIs inside `agent-domain/`. Keep exports curated in `index.ts` (no `export *`) and never re-export `agent-domain/` from the root `@lody/shared` barrel.
- Enforce structural invariants in types: use branded `AgentWireSessionId` (`asAgentWireSessionId`) for wire session identifiers and discriminated unions for `SessionScope` (`root | child`, with `RootSessionScope` / `rootSessionScope` for root-only APIs), `DomainConfigOption` (`boolean | select`), `DomainMessageUpsertedEvent` (`assistant | session_message | user | thought`), `EntityStoreTransition`, `SessionActivitySnapshot` (`stopReason` only when `idle`; `error` only when `idle` with `stopReason === 'error'`, plus `IdleSessionActivitySnapshot`), and `DomainActivityChangedEvent` (`authority: 'protocol' | 'advisory'`, where `advisory` is `RootSessionScope`-only and forbids `stopReason`, `error`, and `usage`).
- `AgentSessionPorts.setConfigOption` returns `readonly DomainConfigOption[] | undefined` so an explicit `[]` replacement stays distinct from an omitted `undefined` fallback.

## Non-type runtime invariants

TypeScript cannot enforce the following invariants; preserve every one across edits:

- **Top-level `_meta` key replacement**: `applyMetaKeyPatch` replaces each defined top-level key whole (no deep merge), deletes keys set to `null`, preserves omitted keys, and clears the whole object when `incoming === null`.
- **V2-over-V1 extension precedence**: `readLodyExtensionMeta` always prefers reverse-DNS `ai.lody/<feature>` over legacy `_meta.lody.<legacyKey>`.
- **Recursive replay cursor and entity purge**: `resetSessionCursorsForReplay` and `resetSessionEntitiesForReplay` recursively remove descendant child sessions and drop every cursor, entity, subagent record, and acknowledged user-message echo ID belonging to the reset session or removed descendants. Resolve fork cursors exclusively through `resolveForkCursorId()` / `resolveEntityForkCursorId()` (`turn` -> `message` -> `tool_call` -> direct forkable `cursorId`); never read the private `Symbol`-keyed indexes directly.
- **Streaming UTF-8 terminal decoding and echo suppression**: `AcpEntityStore` decodes base64 `terminal_output_chunk` frames with a per-terminal streaming `TextDecoder` (`{ stream: true }`, flushed only once on terminal completion/failure/cancellation) so split multi-byte sequences never emit `U+FFFD`. Live `user_message` / `user_message_chunk` frames arriving while a `session/prompt` submission is bracketed via `beginUserMessageSubmission` / `endUserMessageSubmission` or matching a `messageId` registered via `registerSubmittedUserMessageId` are suppressed until replay reset; explicit empty `content: []` upserts reset buffered message content without emitting blank frames; terminal subagent states (`completed | failed | cancelled`) are monotonic and reject both status regressions and late child output.
