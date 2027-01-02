# Lody MCP help on demand and compact command schemas

Status: implemented
Translation: current

[中文](2026-12-01-mcp-help-on-demand.zh.md)

## Abstract

Agents had to read a command's full `lody_help` before every Lody command and again
after each context compaction, and every prompt repeated that rule. The full help of
`lody_session_create` was 17 KB, enough for some clients to truncate. The owner
approved a narrower rule: read help before first using create, chat or automation in a
conversation, and read other help on demand. Only the first prompt of an ACP session
carries the rule. Default help now returns semantics and the nested field notes the
catalog omits, `detail: "full"` returns a compact signature, and batch or legacy
material sits in sections. The catalog shrinks from 28,379 to 25,332 bytes and
default create help from 17,057 to 4,833 bytes. Whether agents follow the narrower
rule, or misread fields they now see only as notes, is unmeasured.

## Problem

Two field reports from long orchestration sessions described the same cost. In one,
`lody_help` was 22% of 252 Lody calls, and the help for `lody_session_create` was read
12 times across 12 compactions. Aggregate counts from the maintainer's own transcripts
showed the same pattern: help was 35% of Lody calls in one client and 5.5% in another,
and no help call ever passed `action`. The schema half of the help was mostly
repetition. In `lody_session_create` the single-mode fields appeared three times (top
level, `defaults`, `items[]`), so 6.4 of 11.4 KB of schema was repeated descriptions.
In the catalog, the two batch copies were 3.35 KB, 12% of the whole `tools/list`, for
a mode used in about 5% of creates.

## Decision

- **Rule (owner-approved 2026-12-01, one sentence per surface).**
  `LODY_HELP_INSTRUCTIONS`: "Before first using lody_session_create or
  lody_automation in this conversation, read its lody_help({command}); for other Lody
  commands, read help when their rules are unclear or a call fails, and add
  detail:"full" for the complete signature." (`lody_session_chat` was originally in the
  list and later dropped once queue mode became the default.) The list comes from
  `LODY_HELP_FIRST_COMMANDS`, and a test requires each name to be published. These
  commands carry the semantics that schemas cannot express: directory placement and
  automation conditions.
- **Placement (owner-approved 2026-12-01).** The sentence stays in the server
  instructions. The prompt reminder that carries it, the GenUI resource pointer
  ([GenUI first-turn discovery](2027-01-01-genui-first-turn-discovery.md)), and the
  approved PR link sentence ([action tools](2026-11-21-mcp-action-tools.md)) go only on
  the first prompt of an ACP session (`firstAcpTurn`, from the absence of a stored ACP
  session id). Repeating "after compaction, fetch it again" in every prompt caused the
  re-reads.
- **`lody_help` description (owner-approved 2026-12-01).** "Command semantics on
  demand; detail:"full" adds the complete signature; section:"batch"/"legacy" read
  those parts."
- **Help forms.** The default reply returns the description, the nested field notes
  that the catalog strips (`fields`, by path), and section names. For action tools it
  returns each action's description and one-line field summary. `detail: "full"` adds
  a TypeScript-like signature. `section` returns batch or legacy guidance with the
  signature of the marked fields. The batch and legacy wait guidance moved out of the
  create/chat descriptions into those sections.
- **One source.** Zod remains the validator and the only schema. `tool-signature.ts`
  renders help from Zod's JSON output: titled schemas (`WorkContext`, `CreateItem`)
  are written once, and lone `>=1` bounds and patterns behind a `format` are dropped.
  Field metadata `HELP_SECTION_KEY` and `CATALOG_COLLAPSE_KEY` mark legacy, batch and
  collapsed fields. A coverage test requires every field description to be reachable
  from the catalog, default help or a section.
- **Catalog.** Legacy `wait`/`timeoutSeconds` are no longer published, but validation
  still accepts them. `lody_session_create` publishes `items`/`defaults` as a type and
  a phrase. Batch chat keeps its small item schema. Action phrases name the fields of
  `session_manage.archive`, `catalog.machines` and `operation.get`, the top three
  actions by pre-merge call counts. A failed action call ends with that action's field
  summary, and the reminder names the action.
- **Batch bound.** Create and chat batches accept at most 20 items in the schema itself
  (previously 1,000 in the schema, with 20 enforced at runtime). More than 20 is now a
  validation issue instead of `BATCH_TOO_LARGE`, at the owner's choice.

## Alternatives

- **Default to the full help, slimmed.** Rejected: most calls pass only `command`, so
  the default sets the cost of nearly every read.
- **Default to the description alone.** Rejected: it would drop the nested notes,
  including that `workContext.github.branch` is a base and not a branch to check out,
  which a field report misread.
- **Choose the default tier per tool by hand.** Rejected: the judgment drifts as fields
  change. The coverage test protects the same property mechanically.
- **Hand-written published schemas.** Rejected: they create a second source that can
  drift from validation.
- **Zod `reused: "ref"` or `$ref` in the catalog.** Rejected: `reused` removes only the
  `defaults`/`items` duplicate, and support for `$ref` in MCP-to-model converters is
  unverified.
- **Publish 20 but validate 1,000 to keep `BATCH_TOO_LARGE`.** Rejected by the owner in
  favour of one bound.

## Consequences

- An agent compacted past its first prompt keeps the rule only through server
  instructions, which some clients may not surface, and the reminder appended to each
  failure.
- A Session whose stored ACP session cannot resume and is recreated receives no
  first-turn reminder, because the stored id still exists.
- A client that validates arguments locally against the published schema rejects
  legacy `wait`. Server compatibility remains for clients that send it anyway.

## Measurements

In-memory MCP client against `buildLodyMcpServer()` on Linux, before and after this
change. Byte counts are compact JSON.

| Payload | Before | After |
| --- | --- | --- |
| `tools/list` | 28,379 | 25,332 |
| `lody_session_create` catalog entry | 7,463 | 4,506 |
| `lody_session_create` help (default / full) | 17,057 | 4,833 / 9,657 |
| `lody_session_chat` help | 7,285 | 3,548 |
| `lody_schedule` help | 11,030 | 5,235 |
| Sum of default help for all commands | 92,718 | 50,558 |

## Verification

- `apps/cli/src/mcp/tool-help.test.ts`: default, full and action help forms; sections;
  unpublished legacy and collapsed fields keep validation; action field summaries.
- `apps/cli/src/mcp/lody-mcp-server.test.ts`: the instruction sentence, published
  help-first names, catalog shape, the 20-item bound and the description coverage test.
- `apps/cli/tests/session-execution-helpers.test.ts`: the reminder only on the first
  ACP turn.
- Not verified: agent compliance with the narrower rule in live provider sessions, or
  how clients surface server instructions after compaction.
