# apps/cli/src/agent/drivers

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Wire protocol drivers (`v1/`, `v2/`) and shared Lody extension ports (`extensions/`).

## Boundary invariants

- `drivers/` is the exclusive home for wire-level `@agentclientprotocol/sdk/*` and `acp-extension-core` codecs and RPC bindings; translate all wire notifications, capabilities, and config snapshots into `@lody/shared/agent-domain` before crossing into `runtime/`.
- `v1/` (`v1-driver.ts`, `v1-uplift-mapper.ts`, `v1-ports.ts`) must import from `@agentclientprotocol/sdk/unstable` rather than the root `@agentclientprotocol/sdk` entrypoint: the root v1 entrypoint strips unstable fields (`configOptions`, `session/fork`, `PromptResponse.usage`) during Zod parsing.
- Keep V1-exclusive provider workarounds (`cognition.ai/subagent_context` filtering, Grok `clientIdentifier`, Codex V1 `codex-retry` synthetic rows, Antigravity `update.name` projection, and V1 legacy AskUserQuestion dual-write metadata) quarantined inside `drivers/v1/quirks/`; never copy V1 quirks into `drivers/v2/` or `runtime/`.
- `extensions/lody-meta-codec.ts` must encode V2 extension `_meta` using reverse-DNS top-level keys (`ai.lody/<feature>`) so V2 key-level `_meta` patches never clobber sibling keys, while decoding both `ai.lody/*` and legacy V1 `_meta.lody.*` payloads.
