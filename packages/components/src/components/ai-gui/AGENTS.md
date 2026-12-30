# components/ai-gui

Ownership: [README.md](README.md).

## Stream And Search

- Search indexes prose only: user/assistant text, thinking, and proposed-plan
  markdown, including folded prose; matches open their groups. Never index tools
  (titles/JSON/output), terminals, diffs, plan checklists, goals, or worktree script
  output. Never wire `searchBlockId` to tool, terminal, or diff renderers.
- Window stream readiness must use the same hydration/initial-scroll conditions as
  viewport visibility; hydrated history alone cannot reveal a native window.
- Stream scrolling uses `ConversationListHandle` and the
  [engine](../../lib/conversation-scroll/AGENTS.md) only. Use turn-ID keys through
  local/history handoff. Local UI stays outside history/outline/export and owner
  facts; its selection has no history lease.
  Map history indexes to rows. Collapsed activity is one row; expanded details
  are siblings, never nested scrollers or fixed-height panels.
  Manual disclosure scrolling follows [the header-position contract](README.md#manual-disclosures).
- Native selection retains its row corridor and history leases: hold prose/folding,
  keep actions live, release on clear. [Contract](README.md#native-text-selection).
- Quote positions: capture and locate share `contentTextNodes`; changing what it skips or
  counts breaks saved drafts. The draft alone decides highlights; sources are never sent,
  and ambiguous text stays unpainted.
- `buildChatStreamItems()` must drop empty assistant entries and de-duplicate
  history ids.
- `leadingContent` is a real first row: include it in sticky counts and scroll
  targets; never overlay or persist it.
- Empty state stays outside the list even with an empty leading Fragment; zero-height
  caches can hide the first user row. Keep activity labels/tones and one header inset.
- Progress cards: [contract](README.md#creation-progress). Bind status to the
  target Turn and subscribe only to its title; `progressMessageId` deduplicates
  creates only. Adjacent create/chat/settle records share one card listing each
  Session once;
  retain hydration. Keep concrete cards; hide contentless successes and empty batches.
- The scroll-to-latest control (`shared/scroll-to-latest-button.tsx`, shared with Bot IM)
  keeps the down arrow permanently visible and shows live work via a GPU-composited
  outer arc on an HTML wrapper (never an animated SVG element), omitting the arc
  during permission waits, idle states, and exit transitions.

## Turn Folding And Layout

- Work regions start expanded while streaming and may be folded by the reader.
  Finished turns keep the final contiguous text run before trailing attachments,
  plans and notices visible, and fold earlier text with thoughts and tool calls.
  Apply this rule per plan segment regardless of ACP phase or provider.
  Interrupted work without a visible result stays expanded. Expanded details keep
  chronological order, with the header before the first work item.
- Plan approval cuts a live turn by ACP kind `switch_mode`, never title.
  `plan-surface.ts` prefers nonempty `rawInput.plan` over replaceable tool content.
  Keep `workBlockKeys`, `hasVisibleFinalContent`, last-item visibility and expansion
  keys per segment. Only the last segment shows duration; earlier segments say
  "Finished working".
- A finished `shouldUseWorkedGroup` requires foldable work and visible final
  content outside `workBlockKeys`. A cancelled/interrupted or tool-only turn
  with no answer stays expanded; `message.finished` cannot prove completion
  alone. A reused entry reopening upstream
  must clear `finished` and `endedAt` (see
  `apps/cli/src/session/AGENTS.md`).
- Thought/tool timelines are compact, transparent, 13px and glyph-free; verbs label
  steps. Execute calls are not cards. Disclosure labels lead, chevrons trail
  (desktop: hover-only, body type, no fill). Every provider shows thoughts:
  adjacent thoughts and tools share one default-closed group; explicit toggles win
  (opening one pins its `WorkedGroup` open unless closed; see [README](README.md#manual-disclosures)).
  Thought prose uses answer typography, secondary ink and shared work folding. Footers show config, not author identity.
- An expanded tool step is ONE `ToolDetailSheet` (`tool-call-detail.tsx`): composer
  fill + card shadow, no header restating the row, sections in content order. Only
  the command is highlighted, via the Shiki worker; output stays ANSI text. Drop
  text blocks that echo the command. [Note](../../../../../.agents/notes/implemented/feature/2026-09-26-tool-step-detail-sheet.md).
- Duration has one owner: desktop uses `WorkedGroupHeader` for folded turns and
  the footer after buttons otherwise; mobile always uses the footer before
  buttons, and the worked header suppresses its copy. Preserve
  `MOBILE_TURN_ACTION_LEADING_INSET_PX` so actions clear the edge-back strip.
  Mobile buttons rest hidden but the newest turn's; a tap reveals one message's.
- Live status precedes a trailing subagent task summary, including when the turn
  has no footer.
- Streaming replies use a direct Copy action and turn-config info (set at open);
  Fork controls and loading need a finished turn.
- Post-switch fork blocking (`lastAgentSwitchedTurnIndex`) reverse-scans hydrated `message` and unhydrated `placeholder` rows using `@lody/shared`'s `isAgentSwitchedEntry`, rendering `AgentSwitchedMeta` notices.
- `ConversationColumn` owns the gutter; row shells add no horizontal pad. EVERY
  row shares one rail: prose, process labels/steps, live status and the mobile
  footer sit at `conversation.railInset`; thought prose aligns with its label.
  Footer bleed is trailing-only (`marginRight: '-7px'`). See `AssistantTurnAlignment.stories`.
- The trailing row (`trailingContent`: pending sends, continuation notes) is
  full-bleed like the scroller, so each item mounts its own `ConversationColumn`.
  Stream rows never rely on the row shell for width or gutter.
- Follow the StyleX [spacing contract](../../../../../specs/conversation-rhythm.md).
  User rows own `responseGap`; assistant tails own `roundGap` (desktop: including
  footer/metadata; mobile: below the footer).
  Cache/memo include boundaries. Expanded work preserves prose and summary gaps.

## Conversation Outline

- Outline, arrival-intent and row-index-to-scroll changes follow
  [conversation-outline.md](conversation-outline.md): only `scrollRowToTop` converts,
  group toggles never scroll, and each jump issues once; the engine holds its row at top.

## Content Contracts

- Conversation file-path candidates become interactive only for an absolute path
  or an exact match in the owning Session's file index. Unconfirmed relative paths
  keep their text/code presentation. Open known targets directly; copy actions use
  the authored path without file resolution or a worktree picker.

- Child cancel requires subagentCancellation/subagentEvents v1, `support.cancel`
  and an exact parent turn; never Stop the parent or invent state. Dialogs reuse
  parent renderers/grouping, one scroller, and read run bodies only while open:
  [task/dialog contract](README.md#subagent-tasks).

- Text roles: `@lody/ui`; prose: `conversation.readingLeading`; compact prose/code:
  subheadline, no nested `em`. Message sizes: `conversation-font-size-classes.ts`;
  hosts require CSS typed division. Stream engine: live turns only;
  remounts show existing text immediately and animate only additions.
- Rendering and search share CJK emphasis rules.
- A Mermaid diagram in a message is drawn inline, not as a card, and is a still
  preview until a pointer click activates it. An unmodified wheel is NEVER taken
  — activated or not. Deactivation preserves pan/zoom and activation adds no
  outline; see the [inline view contract](../../../../../specs/mermaid-inline-view.md).
  `mermaid-diagram-viewer.tsx` stays the only full-screen surface, reached from
  the block's action bar. Invariants:
  [mermaid-diagram-rendering.md](mermaid-diagram-rendering.md).
- `chat_failed` and `agent_warning` share ONE always-open `AgentNoticeBanner`
  (`machineCondition`: one closed line), never a modal, and fold onto the emitting assistant row at RENDER time only —
  never into the `ConversationView` that copy/share/replay read. Extraction
  stays in `chat-failed-error-report.ts`. Invariants, tones, and capacity-retry
  consent: [agent-notices.md](agent-notices.md).
- Legacy terminal preview bounds live in `terminal-preview.ts`. Never send full legacy output through
  ANSI parsing, search, or React rendering.
- `assistant-edited-files.tsx` shows four paths before expanding, no per-file
  pills, list on `--background`.
- Update `message-content-guards.ts` with every shared `MessageContent` variant.
  `isMessageContent` gates rendering; a missing case silently drops the item.
- A user entry marked by `SessionMeta.lastMissingHistoryUserMsgId` renders the
  terminal "Not delivered" label. That label is the only recovery entry: its
  dialog resends the same content as a new ordinary message, then marks the old
  entry `canceled` while retaining the marker as a tombstone. Never automatically
  dispatch or revive the old turn.
- Frozen Agent/Role and external authors never use human profiles or live catalogs. Human names
  sit right of time; only desktop avatars open accessible name/email cards.
- Attachment layout, preview continuity, and mobile previews follow
  [session-files-rendering.md](session-files-rendering.md).
- Markdown images remember each source's natural size or failure for the page's
  life: a virtualized remount must render at its final height (failed sources show alt text).
- Live file Markdown images and plain-text image links use the owning file provider:
  same-machine reads are automatic; remote ones need a per-image click. Anonymous
  shares never get this resolver. Release own Blob URLs; drop late reads.
- Allowlist `lody://today/...` via `parseTodayLink` in `markdownUrlTransform`, rendering clickable chips only when `useTodayLinkNavigator()` is live and `!readonly` (inert `<span>` in read-only shares).
- Native Markdown selection copy (`markdown-selection-copy.ts`) stays DOM-free on import, installs ref-counted per `ownerDocument` with `@lody/ui/dom-realm` guards after `useConversationTextSelection`'s capture guard, emits `style="font-weight: 700"` on copied headings without `<strong>`, keeps message/code copy buttons raw text, and keeps GitHub chip kinds in `aria-label` via `useGitHubReferenceChip` rather than hidden text nodes.
