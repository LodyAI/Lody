# MCP create titles, agent config ambiguity and machine listings

Status: implemented
Translation: current

[中文](2026-12-01-mcp-create-and-catalog-readability.zh.md)

## Abstract

Three small MCP frictions surfaced in field reports and in a maintainer's own
delegation run. A single `lody_session_create` could not name its Session, so agents
guessed the batch-only `label` and got a bare validation error. An ambiguous agent
config error asked for the CLI flag `--agent-config` and listed every config by name
only, so five `Claude Code` entries could not be told apart. `lody_catalog` `machines`
returned about 2 KB of protocol capabilities per machine plus quota windows whose reset
had long passed. Create now takes `title`, the ambiguity error names `agentConfigId` and
ranks the candidates most recently run on that machine, and machines omit capabilities
by default and leave out expired windows. Deleting stale quota rows is deferred.

## Decision

- **`title` at create.** Single mode and batch items accept `title` (up to 200
  characters). It enters the frozen canonical command, so retries and daemon recovery
  create the same name. It uses the existing CLI `--title` path, `titleSource: 'user'`,
  so generated titles never replace it, as for a rename
  ([title ownership](../architecture/2026-09-08-acp-owned-session-titles.md)). The
  source is the user even though an agent wrote it, matching rename. Separating agent
  and user names would change both places together.
- **`label` stays a result label.** Accepting `label` in single mode, or treating it as
  a title, was rejected. The first makes an agent believe it named the Session when it
  did not. The second renames existing batch callers' Sessions with their short labels.
  A single create that passes `label` gets a validation issue naming `title`.
- **Ambiguous agent config.** `AgentConfigAmbiguousError` carries the candidates. The
  MCP boundary renders `AGENT_CONFIG_AMBIGUOUS` (`INVALID_ITEM` in batch items) with
  `agentConfigId` and the five candidates most recently run on the target machine, each
  with id, name, description, brand, model and last run time, and points the rest to
  `lody_catalog` `agent_configs`. "Run" means a Session there whose agent replied
  (`lastModel` set), so a configured but signed-out account sorts below one that
  works. It still fails rather than choosing the most recent config, because explicit
  choices stay strict and a guess can spend another account's quota. The CLI wording is
  unchanged.
- **Machine listings.** `protocolCapabilities` negotiate between clients and daemons,
  so the agent listing omits them unless `verbose` is passed. The CLI passes it. A
  quota window whose reset has passed is left out, because it no longer describes
  usage.

## Discovery and deferred work

Each rate-limit key (`agentConfigId`, `cliType`, `limitId`) stores only the latest
snapshot, so old resets do not accumulate. Stale windows have two sources: rows written
before per-config keys existed, which current versions never overwrite and nothing
deletes, and snapshots of configs unused since. Because the list sorted by usage before
taking 20 windows, stale high-usage rows came first. Exhaustion checks were unaffected,
since `agentConfigQuotaResetAt` reads only future resets. Deleting the stale rows is
deferred: it is a CRDT deletion that syncs to every client, and older desktop and mobile
quota views may still read the legacy rows.

## Verification

- `apps/cli/src/mcp/lody-mcp-server.test.ts`: `title` accepted and bounded in both
  modes, the single-mode `label` hint, `title` in the canonical command and create
  options, candidate ranking and the MCP ambiguity reply.
- `apps/cli/src/lib/resource-discovery.test.ts`: with an injected clock, expired
  windows are omitted and capabilities appear only with `verbose`.
- Not verified: daemon recovery of a titled create end to end. `materializeOperationTarget`
  reads `title` from the canonical command, but no test exercises that path.
