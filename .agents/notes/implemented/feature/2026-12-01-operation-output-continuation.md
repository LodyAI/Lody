# Operation output continuation

Status: implemented
Translation: current

[中文](2026-12-01-operation-output-continuation.zh.md)

## Abstract

A delegated result returns to the requester as an 8 KiB head/tail preview. Before this
change the middle was simply dropped: `lody_operation` stored only the same preview, and
`lody_session_history` showed only an assistant entry's last text block, with no way to
read inside a long entry. Reviews of 8-12 KB therefore took several reads, and some text
could not be read at all. A truncated preview now records the omitted character range
and a `continue` pointer, written before the text, and `lody_session_history({turnId,
offset})` pages exactly the text the preview was cut from. History authors become
compact by default. Older clients keep a history copy in the old preview shape; an MCP
process older than its daemon may still reject new store rows.

## Problem

Two field reports from long orchestration sessions described the cost. Completion
previews were cut, `lody_operation` returned the same cut text, a 100,000-character
history read was truncated again by the client and saved to a file, and the agent then
reassembled the text from byte offsets in that file. The code confirmed two gaps.
History assistant text used the last visible item, while previews joined every text
item, so neither offsets nor content matched. Help also stated that paging cannot recover
text missing inside a truncated entry.

## Decision

- **Preview shape.** `output` keeps the head/tail preview within 8 KiB (decided over
  head-only, because conclusions often sit at the end). A truncated preview adds
  `totalChars`, `omitted {from, to}` and `continue {sessionId, turnId, offset}`, in that
  key order, before `text`. Offsets count Unicode code points, matching history
  `maxChars`. The bound stays 8 KiB: with an exact continuation the cost of truncation
  is one read, while a larger default would cost every result in every parallel batch.
- **Continuation read.** `lody_session_history` accepts `turnId` and `offset` and
  returns one entry: `{id, role, author?, timestamp, totalChars, offset, nextOffset?,
  text}`. Reads default to 8,000 characters (within `maxChars` and the 128 KiB reply
  bound). An assistant entry reads every visible text item joined, the same function
  (`assistantOutputText`) as the preview. The read reuses the history tool's
  authorization; no second read entry point exists (extending `lody_operation` was
  rejected for that reason). `turnId` rejects page arguments.
- **Completion bound.** When the store fits a whole completion into 64 KiB it re-cuts each
  structured preview from its own head and tail and keeps the range exact. Previews
  stored before ranges keep the byte-only `omittedBytes` path.
- **Compatibility.** The Session history copy of a completion (`operation_completion`)
  keeps only `text`, `truncated` and `omittedBytes`. Older desktop and mobile readers
  parse it strictly, and agents get the continuation from the store and inline batch
  preview anyway.
- **Compact authors.** History entries return `author` as kind, name, Role and model
  name, plus the source Session and Turn when the author belongs to another Session
  (agent-origin inputs). `verbose: true` returns the full record. The CLI `lody session
  history` output is unchanged.

## Alternatives

- **Head-only preview.** Rejected: it drops conclusions written at the end.
- **A 12 KiB default or a caller-set inline limit.** Rejected: a larger default costs
  context in every result, and a caller-set limit is one more value to guess.
- **`lody_operation` action `output`.** Rejected: it would add a second history read
  path with its own authorization.
- **Plain-text history format.** Rejected: it would lose the structured `isError`,
  `truncated` and `originalChars` markers.

## Consequences

- An MCP process started before an upgrade parses Operation store rows with the old
  strict schema and rejects rows written by the new daemon until that agent restarts.
- A client that truncates its own input can still hide the text, but the pointer sits
  near the start of each result item.

## Verification

- `apps/cli/src/mcp/session-history-handler.test.ts`: over a real Loro reader, reading
  `continue` in chunks restores exactly the omitted text of a multi-item, non-ASCII
  reply. Also byte bounding, compact and verbose authors, and `TURN_NOT_FOUND`.
- `apps/cli/src/orchestration/operation-store.test.ts`: twelve 8 KiB previews re-cut to
  fit 64 KiB with exact ranges and pointers.
- `apps/cli/src/orchestration/inbox/inbox.test.ts`: the agent preview carries
  `continue`, and the history copy keeps the old keys.
- `apps/cli/src/mcp/lody-mcp-server.test.ts`: `turnId`/`offset` argument rules.
- Not verified: how often agents use `continue`, or how individual clients truncate
  delegated results.
