# apps/cli/src/agent/drivers

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Wire protocol drivers (`v1/`, `v2/`) and shared Lody extension ports (`extensions/`). Design rationale and P1 > P2 > P3 routing boundaries are recorded in [ACP v2 dual-driver architecture](../../../../../.agents/notes/implemented/architecture/2026-12-01-acp-v2-dual-driver-architecture.md).

## Boundary invariants

- `drivers/` is the exclusive home for wire-level `@agentclientprotocol/sdk/*` and `acp-extension-core` codecs and RPC bindings; translate all wire notifications, capabilities, and config snapshots into `@lody/shared/agent-domain` before crossing into `runtime/`.
- `v2/` (`v2-driver.ts`, `v2-event-mapper.ts`, `v2-ports.ts`, `mcp-over-acp-bridge.ts`) binds `@agentclientprotocol/sdk/experimental/v2/unstable` and must remain 100% provider-neutral: never add `agentType` branches or V1 imports inside `v2/`. Serialize inbound `session/update` notifications in arrival order, honor `$/cancel_request` `AbortSignal`s on `request_permission` and `elicitation/create`, filter `mcpServers` strictly against negotiated `capabilities.mcpTransports` and absolute-path `stdio` rules, and forward inbound `mcp/message` calls out-of-process to `lody-mcp-http-host` so MCP tools never run inside the daemon process.
- `negotiate-connection.ts` negotiates V2-first over real JSON-RPC `Stream`s via a Detachable Stream Valve and verifies V2 `InitializeResponse.info` before locking onto V2, so V1 peers answering `{ protocolVersion: 1 }`, echoing `protocolVersion` without V2 `info`, or returning `-32022` / `-32602` detach cleanly without closing the underlying stream.
- `v1/` (`v1-driver.ts`, `v1-uplift-mapper.ts`, `v1-ports.ts`) must import from `@agentclientprotocol/sdk/unstable` rather than the root `@agentclientprotocol/sdk` entrypoint: the root v1 entrypoint strips unstable fields (`configOptions`, `session/fork`, `PromptResponse.usage`) during Zod parsing.
- Keep V1-exclusive provider workarounds (`cognition.ai/subagent_context` filtering, Grok `clientIdentifier`, Codex V1 `codex-retry` synthetic rows, Antigravity `update.name` projection, and V1 legacy AskUserQuestion dual-write metadata) quarantined inside `drivers/v1/quirks/`; never copy V1 quirks into `drivers/v2/` or `runtime/`.
- `extensions/lody-meta-codec.ts` must encode V2 extension `_meta` using reverse-DNS top-level keys (`ai.lody/<feature>`) so V2 key-level `_meta` patches never clobber sibling keys, while decoding both `ai.lody/*` and legacy V1 `_meta.lody.*` payloads.
