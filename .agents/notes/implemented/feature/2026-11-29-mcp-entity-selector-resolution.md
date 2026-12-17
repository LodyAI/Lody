# Stateless entity selector resolution and bounded candidate hints on MCP boundaries

Status: implemented
Translation: current

[中文](2026-11-29-mcp-entity-selector-resolution.zh.md)

## Abstract

Session mentions, Agent Role mentions, Machine identifiers, Agent configurations, Local Projects, and workspace MCP servers use 36-character UUIDs that models occasionally mistype when transcribing them into tool arguments. `lody_session_*`, `lody_catalog`, and CLI `session` commands now resolve human-readable selectors—committed Turn `MessageTextSpan` labels, unique `@slug`s, target aliases, names, and 4–35 character ID prefixes—into canonical UUIDs at the boundary (`apps/cli/src/mcp/entity-selector.ts`) before `LodyOperationStore` fingerprints or Loro records are persisted, failing closed with authorized `Did you mean` candidates on ambiguity or typos.

## Decision & Verification

- **Stateless boundary resolution & authorization.** Selectors resolve exact IDs/URIs first, then sanitized `MessageTextSpan` records on the driving and recent user turns, then readable `@slug`/alias/name matches, and finally unique short ID prefixes. Candidates and `Did you mean` hints filter through `canReadAgentRole`, target-machine access, and a local-only Session predicate (`canSuggestSession`); `lody_schedule` and `lody_agent_role` authoring stay unchanged.
- **Canonicalized idempotent Operations.** `lody_session_create` (`onResolvedTargets`) and `lody_session_chat` persist canonical UUIDs so retries with either selectors or canonical IDs match idempotently, while cold workspace MCP catalogs return retryable `SYNC_UNAVAILABLE` before recording an Operation. Verified in [daemon-session-tools.test.ts](../../../../apps/cli/src/mcp/daemon-session-tools.test.ts).
