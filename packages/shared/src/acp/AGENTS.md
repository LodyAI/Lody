# ACP history application

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Parent shared source contracts also apply.

- Apply tool updates as sparse per-toolCallId patches; present content/locations
  lists replace the previous list. ACP content lists are replacements, never
  appends; dedupe replayed notifications.
- Append assistant text and thought deltas verbatim, even when they repeat. Only
  normalize cumulative text at a whole-message upsert with matching identity;
  suppress restore replay at the session boundary, never by text overlap.
- Merge terminal snapshots by overlap into one combined block. Apply the same
  [retention policy](../../../../.agents/notes/implemented/bug-fix/2026-10-22-bound-child-tool-history.md)
  to root and child tools after merging sparse fields. For ordinary live
  `exec_command` successes with a duplicate title and explicit zero exit, keep a
  128-byte UTF-8 title preview and omit terminal detail before writing history.
  Preserve failure and approval information. Never summarize external imports.
- Plan/tool status only advances monotonically; `null` means "no information",
  never a cleared value. Keep `recordedAtMs` from the first persisted sighting.
- Parse `<thinking>`/`<proposed_plan>` only when a tag occupies its own line;
  inline mentions stay text. The content match must not pair a first opening
  tag with a later closing tag.
- rawOutput shapes are per-provider payload quirks (Codex aggregated output,
  Claude Code string output for search tools, Pi truncated flag); treat shape
  detection as best-effort and prefer explicit fields over guesses.
- An imported turn is identified by its hash, and the Rust engine must derive the same
  one or a second import creates conflicts. A change to what a replay becomes also
  changes `apps/cli-rs/crates/runtime/src/history_import` and re-records the fixtures both
  sides test against (`apps/cli/tests/history-import-goldens.test.ts`).
- AskUserQuestion and elicitation parsers ignore any legacy provider deadline fields
  (`autoResolveAfterSeconds`, `autoResolveAt`); human waits never auto-resolve or
  auto-cancel on a timer ([contract](../../../../specs/permission-requests.md)).
