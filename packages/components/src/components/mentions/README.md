# src/components/mentions

Product-level mention sources built on the `src/ui/mention` primitive. Binding
rules live in [AGENTS.md](AGENTS.md); the pipeline and its reasoning live in
[ui-mentions.md](../../../../../.agents/docs/ui-mentions.md).

| Area             | Owner                                                                                                | Responsibility                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Composer entry   | [combined-mention-textarea.tsx](combined-mention-textarea.tsx)                                       | Registers triggers and connects sources to the input.                |
| Menu             | [mention-registry.ts](mention-registry.ts), [mention-two-level-menu.tsx](mention-two-level-menu.tsx) | Builds views and renders rows, including merged typed slash results. |
| Source search    | Source modules below                                                                                 | Apply source-specific visibility and availability before ranking.    |
| Commit lifecycle | [mention-expansion.ts](mention-expansion.ts), [mention-hydration.ts](mention-hydration.ts)           | Preserve and expand selected ranges.                                 |

## Files

- `combined-mention-textarea.tsx` combines sources, hydrators, triggers, and
  `MentionInput` for chat composer usage, and exposes `mentionActionsRef`
  (`insertSessionMention` and `insertPathMentions`) for drop-time insertion.
- `mention-registry.ts` holds the two-level menu contract: category definitions,
  candidate building, and `selectMentionMenuView`. Typed `@` searches merge
  results across categories, prioritizing available Agent Roles and then fuzzy
  relevance. Each row identifies its source; category links follow results.
- `mention-two-level-menu.tsx` renders that contract as the single `@` menu and
  owns the activation latch plus the `menu_open` → `category_enter` → `select`
  funnel, both through `hooks/use-fire-once` rather than private refs.
  `category_enter` is reported from the resolved view, not a row callback: a
  navigation item never fires `onMentionSelect`, and the keyboard route counts.
  Candidate descriptions fill the space between the heading and bottom facts,
  with an ellipsis after the last complete line that fits. Paths stay visible
  and the detail pane does not scroll. See the
  [description sizing decision](../../../../../.agents/notes/implemented/bug-fix/2026-10-20-mention-description-space.md).
- `file-at-mention.tsx` and `mention-project-file-source.ts` load file paths and
  provide draft hydration. GitHub discovery shares its cache and in-flight request;
  fetch failures remain visible without analytics reporting. See the
  [fetch contract](../../../../../specs/mention-file-fetch.md). [`file-search/`](file-search/README.md) owns the
  cancellable Worker, React lifecycle, and bounded path ranking.
- `mention-session-source.ts` owns session slugs, candidates, the slug → id cache,
  hydration, the drop-time insertion, and the before-send expansion. Transfer
  format and the self-drop check live in `lib/session-mention-drag.ts`.
- `mention-agent-role-source.ts` owns the Agent Roles candidates, hydration, and
  the before-send rewrite. `useAgentRoleMentionItems` is the single owner of
  readable Roles and their availability: the menu shows disabled reasons after
  available matches; hydration and expansion use only available Roles. Every
  composer can reach any authorized machine. It reads the visible-machine index,
  so a test that renders a composer stubs it the same way it stubs the session
  source.
- `mention-attachment-source.tsx` owns inline composer attachment chips, `@`
  menu current-attachment candidates, duplicate-filename size disambiguation,
  before-send positional rewrites (`[Image #N: …]` / `[File #N: …]` with
  0-based `attachment` spans), and edit-draft reconstruction when the internal
  `inline-attachments` client extension is active.
- `issue-pr-hash-mention.tsx` provides cached GitHub issue/PR lookup, ranking,
  hydration, and post-insert title hints.
- `mention-skill-source.tsx` provides `$` skill discovery (`￥` and `¥` are menu aliases), provider directory
  filtering, hydration, and the before-send prompt expansion.
- `mention-prompt-shortcut-source.tsx` filters visible and available Prompt
  Shortcuts before the shared slash ranker orders them. Agent Commands use that
  same ranker through `mention-registry.ts`. The ranker lives in
  [command-slash-search.ts](../../lib/command-slash-search.ts); the
  [evaluation](../../../benchmarks/slash-search/README.md) records its behavior.
- `mention-expansion.ts` composes every before-send transform into one hook.
- `mention-hydration.ts` owns the hydrate-the-initial-text-once effect, the range
  merge every source shares, and `forEachAtTokenSpan` — the single definition of
  where an `@` token ends. Both the file and session hydrators scan with it.
- `mention-persistence.ts` stores and restores a draft's ranges.
- `mention-chips.tsx` owns the kind → glyph and kind → colour tables for both chip
  surfaces; `message-text-chips.tsx` paints the transcript chip. Its paste button
  shares the prose baseline through its label, while the clipboard icon stays centered.
  Sent `message_quote` chips activate `useQuoteSourceNavigator()` to scroll to and
  highlight the original passage instead of expanding inline, falling back to a
  read-only Markdown snapshot dialog/drawer when the origin cannot be found.
  Session chips activate through `ai-gui/session-link-context.tsx` and stay inert
  where that navigator is absent or the surface is read-only.
- Composer quotes use the Markdown prose link colour without a background, with outer spacing between
  atomic snapshots. Chat quote drafts reuse external atomic range editing, with a dedicated
  `message_quote` history span. Clicking one follows it to its source like a sent quote
  (`ChatComposer.onNavigateToQuote`), with the read-only preview as the fallback. The shared formatter includes full
  snapshots in ACP text; supported editing rehydrates only validated quote spans.
  The [quote contract](../../../../../specs/conversation-message-quotes.md) and
  [decision/evidence](../../../../../.agents/notes/implemented/feature/2026-11-01-conversation-selection-quote-reintroduction.md)
  distinguish this interaction from generic editable pasted text.
- `mention-rank.ts` and `vscode-fuzzy-score.ts` own matching for files, sessions,
  Roles, Issues, and PRs. The vendored score is taken from the pinned VS Code
  source identified in its header; AGENTS.md states what must survive an update.
- `mention-analytics.ts` centralizes mention analytics event helpers.
- `desktop-slash-command-hub.tsx`, `slash-hub-items.ts`, `slash-hub-session-actions.ts`,
  `slash-hub-types.ts`, and `slash-hub-controller-helpers.ts` implement the desktop `/`
  and `、` Slash Command Hub (backed by `lib/slash-hub-trigger.ts` for trigger and
  global-`/` rules, and `lib/slash-hub-usage.ts` for pick-frequency ranking).
