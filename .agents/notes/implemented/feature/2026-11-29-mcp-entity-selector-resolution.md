# Stateless entity selector resolution and bounded candidate hints on MCP boundaries

Status: implemented
Translation: current

[中文](2026-11-29-mcp-entity-selector-resolution.zh.md)

## Abstract

Session mentions, Agent Role mentions, Machine identifiers, Agent configurations, Local Projects, and workspace MCP servers use 36-character UUIDs that models occasionally mistype by a character when transcribing them into tool arguments. MCP and CLI entrypoints now resolve human-readable selectors—committed Turn `MessageTextSpan` labels, unique `@slug`s, target aliases, names, and Git-style unique short ID prefixes—into canonical UUIDs before Operation fingerprints or proposals are persisted, while keeping canonical UUIDs in Loro CRDTs, `LodyOperationStore`, and `lody://` deep links. When a selector is ambiguous or mistyped, the boundary fails closed inside the existing strict `LodyError` message with `Did you mean` JSON candidates (`shortId`, `name`/`title`, `slug`) filtered to the caller's read/manage authority. The cost is that duplicate unmentioned names or colliding short prefixes still require one clarification turn instead of a stateful per-conversation handle table.

## Decision

- **Stateless resolution order.** [entity-selector.ts](../../../../apps/cli/src/mcp/entity-selector.ts) resolves selectors in deterministic order:
  1. Exact canonical IDs, `lody://` / `session://` URIs, Markdown session links (`[@Title](lody://session/<id>?workspace=<id>)`), and inline Role bracket/compound tokens (`roleId@machineId`).
  2. Sanitized `MessageTextSpan` records (`sanitizeMessageTextSpans`) read from the driving Turn (`sourceTurnId`) first and then newest-first across up to 25 recent user turns in the calling Session. Driving-turn spans disambiguate duplicate Session titles and supply both `roleId` and `machineId` when the user mentioned a specific target of a multi-machine Role.
  3. Unique readable `@slug`, multi-machine Role target `alias` / `@targetSlug`, or case-insensitive `name` (`rootPath` too for Local Projects), plus explicit `@session-title-slug` across active authorized Sessions.
  4. Unique short ID prefixes (4 to 35 characters), failing closed with `*_AMBIGUOUS` when more than one authorized entity matches.
- **Canonicalization before durable acceptance.** `lody_session_create`, `lody_session_chat`, `lody_agent_role`, and `lody_schedule` resolve selectors to canonical IDs before computing retry fingerprints or writing `LodyOperationStore` rows and Loro proposal turns. Retrying the same `operationId` or `requestId` with either a `@slug`/prefix or the canonical UUID hits the same canonical fingerprint, while exact-ID retries on already-accepted single or batch `lody_session_create` and `lody_session_chat` calls reconstruct frozen Role metadata from `LodyOperationStore` before catalog synchronization so cold replicas or deleted Roles/MCP entries still return the stored snapshot (and conflicting inputs still fail with `OPERATION_ID_REUSED`). Cold catalog misses on new selector calls return retryable `SYNC_UNAVAILABLE` (including across daemon IPC for `lody_schedule`) rather than a false `NOT_FOUND`.
- **Fail-closed `Did you mean` hints within strict error schemas.** `LodyErrorSchema` remains `.strict()` for SQLite and Loro `operation_completion` compatibility. Unknown and ambiguous selectors append bounded Damerau-Levenshtein and prefix/substring candidate JSON (`shortId`, `name`/`title`, `slug`) to `error.message`.
- **Visibility and access boundaries.** Daemon Session tool entries freeze the active Turn's `(requesterUserId, sourceTurnId)` once per call and never fall back to the daemon owner if the Turn ends mid-flight. Explicit exact `role.id` in `lody_session_create` retains its direct catalog grant, whereas name, `@slug`, alias, short-prefix matching, `lody_catalog` reads, and `Did you mean` / target-machine error hints filter Roles through `canReadAgentRole` (`canManageAgentRole` on `lody_agent_role` `update`) and authorize each target machine before exposing `machineId`, `machineName`, or target `alias`. Session candidates reuse per-Session read authorization (including `localProjectId` and `rootSessionId` checks on shared machines), returning retryable `SYNC_UNAVAILABLE` if an authorization failure leaves prefix/`@slug` uniqueness uncertain; Machine, AgentConfig, and Local Project candidates require target-machine authorization and filter merged legacy `AgentConfig` rows by `config.machineId`.

## Alternatives considered

- *Dynamic `tools/list_changed` JSON Schema `enum` lists per workspace:* rejected for the same reasons recorded in [MCP action tools](2026-11-21-mcp-action-tools.md): changing tool schemas mid-session invalidates prompt caches, inflates `tools/list` in workspaces with many Sessions, and is ignored by several MCP clients.
- *Stateful short-handle tables (`S1`, `R1`, `M1`) in SQLite:* deferred. Maintaining a separate bidirectional handle mapping across daemon restarts, remote replicas, and delegated sub-sessions adds lifecycle state when stateless `@slug`s, Turn mention spans, and 8-character UUID prefixes already remove raw 36-character UUID transcription.
- *Silent fuzzy auto-correction on mutating calls:* rejected. A one-character edit distance on `lody_session_chat`, `lody_session_manage`, `lody_agent_role`, or `lody_schedule` could mutate or steer the wrong Session, Role, or Machine; failing closed with structured candidates preserves target safety while giving the caller exact handles for the next call.

## Consequences

- Builds on [session mention URI and paste](2026-09-18-session-mention-uri-and-paste.md) and [resource discovery](2026-09-27-resource-discovery.md) without changing wire schemas, Loro document formats, or `lody://` deep links.
- Multi-machine Roles mentioned via a target-specific chip (`@Role-Machine` or `@alias`) no longer require a separate `agentRoleMachineId` argument on `lody_session_create`, while conflicting explicit `agentRoleMachineId` values still fail closed with `AGENT_ROLE_MACHINE_NOT_FOUND`.

## Verification

- Driving-turn and earlier-turn `MessageTextSpan` resolution across duplicate Session titles, multi-machine Role `@slug` / `alias` / short-prefix creation and retry idempotency, `lody_catalog` and `lody_agent_role` selector canonicalization, and private Role / unauthorized Session exclusion from `Did you mean` hints: [daemon Session tool tests](../../../../apps/cli/src/mcp/daemon-session-tools.test.ts).
- Catalog `list`/`get` resolution by Machine name, Role `@slug`, short ID prefix, and Turn mention spans with `Did you mean` hints: [resource discovery tests](../../../../apps/cli/src/lib/resource-discovery.test.ts).
- Schedule `propose` selector canonicalization and retry idempotency across `existing_session`, Role `@slug`, Machine name, AgentConfig prefix, and Local Project name: [schedule command service tests](../../../../apps/cli/src/lib/schedules/schedule-command-service.test.ts).
- CLI Session Machine, AgentConfig, and Local Project prefix/name selection and `Did you mean` candidate formatting: [session command tests](../../../../apps/cli/src/commands/session.test.ts).
- Live token-error recovery rates across external ACP model providers were not benchmarked end to end.
