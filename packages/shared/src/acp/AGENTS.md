# ACP history application

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Parent shared source contracts also apply.

- Apply tool updates as sparse per-toolCallId patches; present content/locations
  lists replace the previous list. ACP content lists are replacements, never
  appends; dedupe replayed notifications.
- Terminal output arrives both in notification streams and tool results: keep
  one canonical combined output block, merge snapshot-style updates by overlap,
  never concatenate. In-place replacement avoids delete+reinsert CRDT churn.
- Plan/tool status only advances monotonically; `null` means "no information",
  never a cleared value. Keep `recordedAtMs` from the first persisted sighting.
- Parse `<thinking>`/`<proposed_plan>` only when a tag occupies its own line;
  inline mentions stay text. The content match must not pair a first opening
  tag with a later closing tag.
- rawOutput shapes are per-provider payload quirks (Codex aggregated output,
  Claude Code string output for search tools, Pi truncated flag); treat shape
  detection as best-effort and prefer explicit fields over guesses.
