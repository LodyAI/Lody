# components/ai-gui

Conversation rendering for a Session: the message stream, assistant turn folding,
the outline rail, and the markdown/terminal/file content surfaces.

Every provider groups adjacent thoughts and tool calls in one default-closed disclosure.
Explicit toggles remain respected. Thought prose
uses the same Markdown typography as ordinary answers, aligned with its disclosure
label and shown in secondary text color; tool
labels and details retain their compact process styling. While streaming,
intermediate prose stays visible in order. When the turn finishes, the final contiguous text run before trailing attachments,
plans or notices stays visible, and the shared work disclosure folds earlier prose and tools;
expanding it restores their order and independent disclosure states. Interrupted
turns without an answer remain visible. Duration follows the shared header/footer
policy. Group identity follows its first entry, so appended tools and thoughts preserve the reader’s expansion choice. This is
presentation only: stored thought/text types and provider delivery remain unchanged.

Binding rules live in [AGENTS.md](AGENTS.md); this file is the directory index and
the reasoning behind those rules.

## Ownership

| Area                    | Owner                                                                                             | Contract                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Stream                  | `view.tsx`, `build-chat-stream-items.ts`                                                          | Stable rows and the conversation scroll engine.                                         |
| User rows               | `view.tsx`                                                                                        | Multi-member sender metadata and desktop profile.                                       |
| Turns                   | `assistant-turn-render-blocks.ts`                                                                 | Activity groups and foldable segments.                                                  |
| Outline                 | `conversation-outline-*`                                                                          | Round ticks and navigation.                                                             |
| Image sharing selection | [`message-selection.tsx`](message-selection.tsx)                                                  | Temporary message selection, drag rectangle, range modifiers, and edge scrolling.       |
| Chat quotes             | [`message-quote-action.tsx`](message-quote-action.tsx)                                            | Portal action over a retained native prose selection, outside viewport layout.          |
| Typography              | [`conversation-font-size-classes.ts`](conversation-font-size-classes.ts), `markdown-renderer.tsx` | Shared text roles; explicit preview size and compact tool prose without nested scaling. |
| Spacing and surfaces    | [`conversation.tokens.stylex.ts`](conversation.tokens.stylex.ts), [`surface.ts`](surface.ts)      | Themeable conversation anatomy, activity rows and user bubbles.                         |

- The [inline editor](user-message-editor.tsx) uses the composer's [mention and quote support](../../../../../.agents/notes/implemented/feature/2026-09-28-edit-resend-mentions.md).
  Its content grows up to 320px, then scrolls within the editor.
- `conversation-outline-rail.tsx` renders one tick per round (a user turn plus its
  work) and a hover preview; `conversation-outline-arrival-intent.ts` decides when
  a pointer heading for a tick counts as arrival.
- `markdown-renderer.tsx` renders finished text with react-markdown and a
  streaming turn with `@lobehub/streamdown`. Finished assistant text uses
  `lib/markdown-parse-cache.ts` to reuse only the raw syntax tree across remounts.
  Each parser configuration retains at most 64 entries, 1,048,576 source characters
  and 8,192 AST nodes; an input above 131,072 characters is not retained. Each
  consumer gets a fresh tree, so transformations, sanitization, URL policy and
  context-dependent components still run. Streaming prefixes bypass the cache. Its dependency patch reveals text
  already present at mount so switching back to a live Session does not replay
  the stream fade ([note](../../../../../.agents/notes/implemented/bug-fix/2026-09-26-streamdown-remount-animation.md)).
  A nonempty session search renders the complete current Markdown without the
  stream reveal animation, so index results and marks update together; clearing
  search resumes the stream engine. Search and outline summaries share
  `lib/session-chat-search.ts`'s CommonMark/GFM text extraction, preserving literal
  punctuation in prose and code while removing parsed formatting delimiters.
  [Decision and synthetic acceptance evidence](../../../../../.agents/notes/implemented/bug-fix/2026-10-07-session-search-literal-punctuation.md).
  User bubbles use `user-message-markdown.tsx` to protect send-time spans during
  parsing and restore interactive chips with their attachment and quote targets.
  Matched user messages show the original text so search offsets stay valid.
  Conversation paragraphs use start alignment during and after streaming; see
  [conversation Markdown alignment](../../../../../.agents/notes/implemented/simplification/2026-09-29-remove-cjk-markdown-justification.md).
  Rendering and search extraction share CJK-friendly emphasis parsing, so bold
  sentences ending in punctuation can touch subsequent prose without exposing
  their markers; see [CJK emphasis](../../../../../specs/markdown-cjk-emphasis.md).
  After mounting in the browser, the renderer acquires the ref-counted document
  copy listener from `markdown-selection-copy.ts` on its `ownerDocument` (bubble
  phase, strictly after `useConversationTextSelection`'s capture guard, with
  `@lody/ui/dom-realm` guards for detached popup windows and zero module-level
  DOM access). Native selection copies normalize GitHub/resource/file chips
  (stripping flex wrappers and decorative icons to clean inline `owner/repo#123`
  links or labels), emit `font-weight: 700` on copied `h1`–`h6` elements so
  editors without native heading blocks such as Slack retain bold without
  injecting `<strong>`, strip embedded code-block/table/mermaid chrome, preserve
  code and diff line breaks, and convert selected KaTeX formulas to LaTeX in
  `text/plain` (`$...$` inline, `$$...$$` display, expanding partial selections)
  while preserving `.katex` HTML. Message and code-block copy buttons stay raw
  source text, and ordinary prose keeps browser default copying. `markdown-selection-copy.ts`
  also owns the shared `MARKDOWN_DOM` markers and range/DOM helpers reused by
  `message-quote-markdown.ts`, `message-quote-navigation.ts`, and `markdown-table.tsx`.
  GitHub reference chips pair their body and localized `aria-label` structurally
  through `useGitHubReferenceChip` rather than emitting an inline visually-hidden
  text node. A pull request chip takes the shared status icon, colour and label
  (`getGitHostPresentation`) once its status is known; otherwise it keeps the plain
  icon and stays an ordinary link. Chips only declare their PR in
  `lib/pull-request-link-status.ts`. One `PullRequestLinkStatusHost` in the workspace
  layout answers for all of them: from Session metadata where a visible Session
  tracks the PR, else through `useRepoPullRequests`, which reads hosted repositories
  by number in one batch and machine or public ones from their recent and open lists
  (an older merged or closed PR there keeps the plain icon). Read-only shares mount no
  host and ask nothing. See the
  [selection copy decision](../../../../../.agents/notes/implemented/feature/2026-12-22-markdown-selection-copy.md).
  `markdown-code-block.tsx` owns fenced
  blocks, wrap, and Markdown-fence preview (`markdown-code-highlight.ts` the Highlights
  tokens). Unsupported optional languages use an isolated Shiki fallback;
  its native grammar registry owns loaded-language state, while Lody shares
  fallback initialization and clears failed initialization for retry.
  `markdown-diff-block.tsx` is the inline diff; `markdown-mermaid-block.tsx`
  renders a closed Mermaid fence. Diagrams are split three ways: `use-mermaid-diagram-canvas.tsx`
  owns activation and the gestures that follow it, `mermaid-inline-canvas.ts` the
  pure zoom/pan geometry, and `mermaid-diagram-viewer.tsx` the full-screen
  surface. Invariants live in
  [mermaid-diagram-rendering.md](mermaid-diagram-rendering.md).
- A `[Title](lody://session/<id>?workspace=<id>)` link (or legacy `session://<id>`)
  renders as a conversation chip. `SessionChatInterface` enables
  `session-link-context.tsx`'s explicit-target deep-link dispatch for both same-
  and cross-workspace links. Ordinary related-session navigation remains separate
  so its last-active-tab restoration cannot override a resource destination.
  Trusted HTTP(S) session URLs for the current workspace also dispatch their exact
  conversation in-app on an ordinary click, including a selected child tab. Other
  workspaces, external origins and modified clicks retain external navigation.
  Without live navigation, or on a read-only share, the chip is inert.
  Message/plan copy and UI/CLI Markdown exports normalize prose references using
  shared `session-link-export`, preserving code examples and stored history.
  Only a known source workspace supplies a missing ID; anonymous readers do not
  borrow the viewer's workspace.
- Conversation file links use `agent-file-link-context.ts`: absolute paths render
  immediately, while relative candidates keep their original text/code until the
  owning Session's file index confirms an exact path. The conversation boundary
  borrows the existing shared index only when a relative candidate appears; leaf
  subscriptions update presentation without reparsing Markdown. Opening goes
  directly to the known path, retaining anchors. Copy uses the authored path,
  without worktree discovery; Codex cards retain their original unencoded path.
  `MarkdownCodexFileCitations.IndexedPaths` shows confirmation and removal.
- `plan-surface.ts` resolves plan approval text from nonempty `rawInput.plan` first,
  then the first nonempty content text block. Claude result updates can replace
  content with a rejection message while retaining the original plan input.
  This also restores historical rejected cards without rewriting session data.
  Content-only adapters retain their fallback; a separate `proposed_plan` row
  still suppresses the card's duplicate. See the
  [rejected-plan fix](../../../../../.agents/notes/implemented/bug-fix/2026-10-22-claude-rejected-plan-display.md).
- `message-content-guards.ts` gates which shared `MessageContent` variants render.
- `assistant-turn-timing.ts` builds the turn popover's timing rows (Started,
  Ended, Duration, and Last update for a running turn) and the live status
  line's "no output for N m" suffix. Durations reuse the "Worked for" resolvers.
  "Running" means presence reports the session active (`liveTurnActivity`),
  never an unfinished history entry. The age combines `ConversationView.lastUpdateAt`
  (in-memory stamp of backend history notifications, counting inside the live
  window from `hooks/use-history-live-window.ts`, which preserves `since` across
  remounts while sync stays live) with `LodySessionPresenceState.o`
  (whole seconds since the daemon's last visible output, relative to `updatedAt`,
  recorded in memory and piggybacked on existing presence heartbeats/transitions
  so switching windows, reconnecting, or opening cold still shows the real
  last-update time). Otherwise the row states a reason:
  syncing, disconnected, or waiting on the user. `view.tsx` passes all of this
  through `LiveTurnContext`. Thresholds are constants in the module.
  [Decision](../../../../../.agents/notes/implemented/feature/2026-10-15-turn-timing-liveness.md).
- Output speed estimates output and reasoning tokens per second for the open
  turn popover. It merges completed and failed tool intervals and explicit retry
  waits within the turn. Thinking and compaction stay in the denominator.
  An approval can overlap a running tool, and history stores only the total
  approval time. Deduct the larger of that total and the merged intervals once.
  Separate waits can therefore leave the estimate low. Duration stays unchanged.
  [DSH](https://cdn.jsdelivr.net/npm/@deepseek-ai/dsh-experimental-client-ui-stats@0.3.0-rc.4/src/client/stats-fold.ts)
  times each step from its first token. Lody lacks those timestamps, so its
  estimate includes first-token latency. Samples under one second after
  deductions, live turns and turns with no output omit the rate.
- The stream and `SessionChatInterface` derive the last completed assistant id
  directly from the same `resolveLastAssistantTurnIds` index query. The parent
  uses its existing conversation-version subscription; the stream does not copy
  this derived value into parent state through an effect. The query retains the
  empty-entry and duplicate-id rules and does not hydrate message bodies. Post-switch
  fork blocking (`lastAgentSwitchedTurnIndex`) inspects both hydrated `message`
  rows and unhydrated `placeholder` rows using `@lody/shared`'s `isAgentSwitchedEntry`,
  and `InlineNoticeDividerRow` renders both `agent_switched` and
  `resume_from_external_chat_history` inline dividers.
  [Decision](../../../../../.agents/notes/implemented/simplification/2026-10-13-completed-assistant-derived-state.md).
- The scroll engine also bounds synchronous unsettled commits across transaction
  restarts. Budget exhaustion records `update-loop`, then reaches the existing
  message-list fallback instead of continuing until React's nested-update limit.
  The fallback preserves the composer and requires explicit retry. The reset
  microtask is counter bookkeeping, not a layout retry or delay.
  [Guard and scope](../../../../../.agents/notes/implemented/bug-fix/2026-10-13-scroll-update-loop-guard.md).
- `markdown-file-image.tsx` binds live file Markdown to its owning provider. Local
  resources load automatically; remote file images show a one-line recessed slot
  (alt, file name, Load image) and load on click. Relative paths use the opened document; Blob URLs last only for the mounted
  image. Uploaded attachments without a file provider keep their existing behavior.
- `chat-failed-error-report.ts` owns raw error extraction; `view.tsx`'s
  `AgentNoticeBanner` renders warnings and failures, and
  `build-chat-stream-items.ts` folds them onto the emitting turn. Invariants live
  in [agent-notices.md](agent-notices.md).
  `terminal-component.tsx` / `terminal-preview.ts` own terminal output;
  `tool-call-detail.tsx` is an expanded tool step's sheet.
  `tool-call-command.ts` formats its command and suppresses text echoes whose
  visible command matches it, including echoes with Markdown-linked paths;
  result text remains in the sheet. The
  [linked-echo fix](../../../../../.agents/notes/implemented/bug-fix/2026-09-29-linked-tool-command-echo.md)
  records the matching boundary.
- `conversation-outline-rail.tsx`, `conversation-outline-rail-geometry.ts`, and
  `conversation-outline-arrival-intent.ts` own the reader-position rail.
  Invariants live in [conversation-outline.md](conversation-outline.md).
- `session-file-card.tsx`, `session-file-preview-dialog.tsx`, and
  [session-files-rendering.md](session-files-rendering.md) own attachment and
  image-preview rendering.

## Queued inputs

Queue badges and unread anchors share the loaded history index. A pending or seen
input behind a running turn waits until an assistant claims its ID. Even an empty
assistant row counts before the first token. Renderers can hide that row without
losing its `userTurnId`. Keep Steer separate. For versioned inputs, preserve
`queueRevisionId` and use the queue owner's delivery evidence for the badge.
Static readers use the same rules on their supplied messages and placeholders.
The lookup must never fetch older pages or hydrate message bodies.

## Spacing and themes

Conversation spacing and colours use the semantic `conversation` StyleX variable
group, derived from `@lody/ui` space, radius and colour tokens or the active VS Code
palette. `surface.ts` owns shared row and bubble styles; the Markdown renderer and
code block own their element styles. A host can apply `createTheme(conversation, …)`
to a subtree to change these values without descendant utility overrides.
`scopedConversationTheme` rebinds the defaults on a host that pins its own CSS
palette, such as a share card. CSS aliases resolve where they are declared;
inheriting the root aliases would retain the app's colours even after that host
changes the underlying theme variables. Share cards also bind the product colour
theme locally. Code-block dark styling respects `.light-scope` and `.dark-scope`.

Activity thought prose uses compact Markdown at the same subheadline size and
leading as its summary and tool rows, in the parent conversation and task dialog.
Reading prose and user text use `readingLeading`, derived from the body role
at 1.2 times its leading (24px at 14px). Compact tool prose and code retain their
control leading. Explicit previews scale the reading token with their own size.
Spacing follows the active interface leading through semantic `responseGap`,
`roundGap`, `activityPitch`, `proseGap`, `paragraphGap`, `surfaceGap` and `listItemGap` tokens.
Progress prose and activity summaries keep the prose gap inside expanded work;
individual tool details keep their compact pitch.
The user row reserves the response gap for its actions. The first assistant row
adds no top gap; its last row reserves the next-round boundary only before a user
turn. Footer actions and the next user's metadata share that reserve; larger
footer content grows naturally. User text retains authored whitespace and the
existing reading rail. The [rhythm Spec](../../../../../specs/conversation-rhythm.md)
owns formulas and size examples; [the decision](../../../../../.agents/notes/implemented/simplification/2026-10-03-conversation-rhythm-stylex.md)
records evidence and retained CSS boundaries.

## Coverage

`InterfaceTypography.stories.tsx` composes real settings and surfaces;
`tests/e2e/interface-typography.spec.ts` checks computed type metrics, portals,
five-tier persistence, legacy preferences, themes and narrow desktop layout.
See the [global scale decision](../../../../../.agents/notes/implemented/simplification/2026-10-03-interface-typography.md)
for scope and retained exceptions.
`AssistantTurnAlignment.ConversationRhythm` renders a synthetic two-round conversation;
`ConversationRhythmTheme` applies a scoped StyleX theme to the same components.
`MobileConversationRhythm` renders the same rounds at phone width: one left rail,
the round gap below the always-visible footer, and only the newest turn's
buttons at rest (`tests/assistant-turn-action-inset.test.ts` covers tap reveal).
`ConversationRhythmReading` and its streaming variant add continuous mixed-script
paragraphs to verify real wrapped-line pitch and compare reading density.
`ConversationRhythmProgress` and its streaming variant interleave long progress
paragraphs with tool summaries to check separation inside and outside folded work.
The no-footer and edited-files variants exercise boundary reserves without a
footer and with taller footer content. The typography browser suite checks all
five interface sizes, measured activity/turn spacing, preserved
user blank lines, keyboard access to actions, list pitch, folding, and token overrides.

`tests/build-chat-stream-items.test.ts`, `tests/conversation-outline*.test.ts`,
`tests/user-message-sender-identity.test.tsx`, the `ExtremeConversation` story,
`AssistantTurnAlignment.stories` (including the scroll-to-latest working and waiting
states), `ConversationViewStream.OpenWithBackgroundFacts` (open, then release fact
batches to check the visible tail), and the multiple-sender states in
`SessionConversationPage.stories.tsx`.

The assistant footer's duration — live and finished on desktop, and the leading
slot on mobile — is pinned by `tests/assistant-turn-action-inset.test.ts`,
`tests/chat-virtual-rows-identity.test.ts`, and
`tests/session-history-duration.test.ts`. The desktop live state is shown by
`AssistantTurnAlignment.stories.tsx`; `MobileTurnDurationSlot.stories.tsx` shows
the mobile live and finished states. `tests/agent-activity-row.test.tsx` covers
live status placement above the subagent task summary, both with and without
footer actions, task-summary expansion, and the scroll-to-latest icon while work
is streaming or waiting for permission. `AssistantTurnAlignment.stories.tsx`
provides the same two states as Storybook interaction stories; its play function
uses a synthetic upward wheel because a real scrollbar gesture is not reliable in
the Storybook canvas.
The [compact duration note](../../../../../.agents/notes/implemented/bug-fix/2026-09-26-compact-duration-spacing.md)
defines locale-specific spacing for these labels.
Turn timing is covered by `tests/assistant-turn-timing.test.ts` (rows, liveness
states, thresholds, local-time formatting) and by `tests/agent-activity-row.test.tsx`
(running and finished popovers, the stale warning, catch-up, waiting and offline
states, and the "no output" status).
`DesktopTurnTimingLive` and `DesktopTurnTimingFinished` in
`AssistantTurnAlignment.stories.tsx` show both popover states.

## Why the rules read the way they do

- **Final answer tails.** Generated `image_group`s and the `switch_mode`
  "Exited Plan Mode" card may follow an answer, so the answer is not necessarily
  the final stream item.

- **Keyed sizes and `bufferSize`.** Placeholder turns expand in the middle of the
  list, so the scroll engine keeps sizes with row keys and holds the reader's row
  through its reading anchor
  ([note](../../../../../.agents/notes/implemented/architecture/2026-09-27-conversation-scroll-engine.md)).
  `bufferSize` is a trade between blank space during a fast scroll and keeping
  resizing rows mounted.
- **Local send continuity.** Ready accepted inputs have individual turn-ID keys
  in the same scroll engine, so a send can anchor before owner history arrives.
  A directory placeholder keeps the local body until formal history is hydrated;
  the formal row then wins once under the same key. These rows stay outside
  authoritative history and outline/export facts. Sending feedback does not imply
  owner delivery or execution. [Decision](../../../../../.agents/notes/implemented/architecture/2026-10-13-backend-independent-send-acceptance.md#local-row-anchoring-and-hydrated-handoff).
- **Touch input before scroll delivery.** The adapter releases following on a single
  upward conversation pan, including its final touch position when no move was
  delivered. The controller adopts post-touch momentum as reader movement even if
  a resize samples it before the scroll event. Taps, pinches, horizontal gestures,
  cancelled touches and nested scrolling do not leave momentum evidence. Model and
  adapter tests cover these orderings; iOS device behavior still needs verification.
- **Native bottom arrival.** The controller samples elastic `scrollTop` in the
  valid range, so overshoot/rebound does not fight a programmatic bottom reset.
  Only conversation input can re-arm follow. An exact-edge arrival retains native
  input; the 4px near-edge and remembered stale-bottom cases snap on `scrollend`.
  Unconfirmed wheel/key evidence expires 100ms after the first animation callback,
  allowing compositor-driven motion to start. Body keys require actual viewport
  movement before releasing follow.
  Boundary inputs, button Space and prevented bubbling keys cannot arm a new
  sequence. Relative layout compensation uses the raw
  elastic offset as its write baseline, while intent and anchors use bounded offsets.
  Focus, pointer input or editing outside the viewport clears previous evidence,
  including when the composer already has focus. Hosts without `scrollend` still
  follow at the exact edge; near-edge recovery needs that native signal.
  [Decision and verification](../../../../../.agents/notes/implemented/bug-fix/2026-10-11-mobile-conversation-bottom-ownership.md).
- **`buildChatStreamItems()` filtering.** An empty assistant entry renders `null`,
  which the scroll engine cannot measure, and a duplicate history id produces a duplicate key
  that desyncs the list.
- **`message.finished`.** It is also set during teardown, so it cannot prove that a
  turn completed.
- **Segment cuts.** A plan approval inside a running turn cuts a segment so the
  implementation stays folded under the plan it came from.
- **`RAIL_TRACK_WIDTH` from the peak width.** An undersized auto-overflow track
  scrolls sideways once magnification widens a tick.
- **One outline jump, no correction pass.** The scroll engine's reading anchor
  keeps the jumped row at the top while the rows around it are measured and
  hydrate. The Virtua-era loop re-issued the jump by a stored row index, which
  went stale as placeholders expanded and landed rounds past the target.
- **Static rendering once a turn finishes.** The stream engine fades only the
  in-flight tail, but it still parses per block and ships lookbehind regex
  literals that Safari < 16.4 cannot parse; finished text never needs either
  ([note](../../../../../.agents/notes/implemented/feature/2026-09-26-lobehub-streamdown.md)).
- **No replay on a live row remount.** A session switch or virtualized row
  remount can mount a stream with existing text. The patched engine seeds that
  text as revealed and continues to animate later additions.
- **The gutter rule.** Conversation rows are absolutely positioned and ignore scroller
  padding, so the rail has to come from `ConversationColumn`.
- **The Mermaid viewer replacement, and click-to-activate in a message.**
  The earlier bundled overlay could not be left on touch, and the pan/zoom canvas
  it wrapped every diagram in swallowed page scrolls that merely passed under one. A
  diagram now becomes a canvas only when the reader asks for one, and an
  unmodified wheel is never taken either way:
  [mermaid-diagram-rendering.md](mermaid-diagram-rendering.md).

## Manual disclosures

Compute the visible answer boundary once per finished segment. The local Loro
reader projects headers for long assistant replies, including streaming ones.
Mounted rows read nested content by container id. The reader retains the last
128 fields. Use lengths and block metadata for summaries so building virtual
rows does not read every body. Search and copy explicitly traverse folded
prose in display order for copy and source order for search. Plugin block ids
count all preceding fences in source order, including unsupported languages.

Opening or closing a work group, tool group, command detail or terminal detail
switches the conversation to reading mode and holds the clicked header at its
screen position. Expanding an inner activity group also records its segment's
`WorkedGroup` as open when previously unset, so live-opened thoughts/tools stay
open when the turn finishes and collapsing the inner group later does not fold
the outer region out from under the clicked header (explicit outer toggles still win). This also applies at the bottom: manually inspecting work takes
precedence over following new output. The reader can resume following by scrolling
to the real bottom or using the scroll-to-latest control.

Mobile also expands in place. If the details would start entirely below the
viewport, it reveals up to 96px (at most a quarter of the viewport), keeping the
header visible. Already visible details cause no adjustment. Closing a long body
near the end may need temporary space below the conversation to avoid a browser
scroll-range clamp; the engine bounds it to one viewport and shrinks it as the
reader scrolls or new output fills it.

Headers opt in with `data-conversation-disclosure`: `group` details become sibling
rows, while `inline` details expand within their row. The scroll adapter captures
the header before React changes the body, then the engine's ordinary reading
anchor owns all positioning. Mobile checks the actual detail position after the
new layout settles, including inline body padding and a group header's removed
tail reserve. Nested file links remain file actions.

When an expanded work group (`WorkedGroupHeader` or `ActivityGroupHeader`) scrolls
above the top edge below the session header, `sticky-work-group.ts` resolves the
innermost active expanded range from virtual row metadata and the scroll handle's
item-space geometry — including after virtualization unmounts the original header
row — and pins a matching summary control overlay below `--conversation-top-inset`.
A worked group's span stops before non-folded prose so final answers are never
occluded; leaving a group or meeting the next expanded group pushes the bar out
with a `translateY` transform. Collapsing from the sticky control anchors the
inline header at the top edge (or directly beneath an active parent sticky header
for nested activity groups) via `preserveDisclosure` and transfers keyboard focus
back to the collapsed inline button with `preventScroll: true`.

`tests/conversation-scroll-engine.test.ts` covers header anchoring, sticky
unmounted-header collapse, later output, bounded collapse space and mobile reveal
thresholds. `tests/chat-virtual-rows-identity.test.ts` covers sticky work-group
range bounds, nested handover, and collapse targets.
`tests/engine-conversation-scroller.test.tsx` covers real click/state commits and
keyboard focus. `tests/e2e/conversation-scroll-engine.spec.ts` exercises the actual
command details in the `CommandDisclosureDesktop` and `CommandDisclosureMobile`
stories and sticky work-group headers in `StickyWorkGroupSummary`. Native device
touch acceptance remains separate from browser coverage.

## Subagent tasks

`subagent-task-panel.tsx` renders a turn's `subagent_task` items as one card of
ruled rows. A row shows the task and its time, followed by any reported model
and reasoning effort. The dialog header shows the same configuration alongside
status and usage. Both surfaces read the child's run snapshot or the model on a
legacy task row. Each missing field is omitted. A running task also shows its
latest step from the last `run.items` entry, then `run.progress`, then the legacy
`summary`/`lastToolName`. While any task is pending or running, the finished turn
keeps this panel after its answer. Once every task is terminal, the panel returns to the
folded work details. When a turn has both agent runs and other tasks (shell
commands, MCP tasks, monitors, scheduled wakeups), the rows split into a Subagents
tab, selected first, and a Tasks tab; each tab shows a spinner while live and
carries no count. `groupOf` infers the split from task types because `taskKind`
marks backgrounding, not agent versus command
([decision](../../../../../.agents/notes/implemented/feature/2026-10-28-subagent-task-tabs.md)).
A row opens the panel's ONE dialog by task id (not a snapshot), so a
streaming run keeps updating inside it and the view follows the end only while
the reader is there. `subagent-run-history.tsx` groups `run.items` with the conversation's
`buildAssistantTurnRenderBlocks`; `view.tsx` supplies the same activity headers,
Markdown, plans and tool detail renderers used by the parent turn. Activity groups
start open and can be folded without hiding the surrounding prose; their state
survives streamed updates. File links use the parent session's file-open callback.
No `searchBlockId` is passed: search indexes the conversation, not a dialog.

`subagent-task-state.tsx` owns task aggregation and display-state helpers;
`subagent-task-panel.tsx` owns rows and the selected task;
`subagent-task-detail.tsx` owns the dialog body and cancellation. Panel, detail and
run-history styles each live in their adjacent `.stylex.ts` file and use shared
conversation spacing and UI text tokens. Claude `local_bash` tasks display as `Bash`,
including Core metadata that carries the type in `actor`. Aggregation joins their
`toolUseId` to an execute tool's `toolCallId` within the same turn and derives the
command from its stored `terminal_command` block. The dialog retains the description
as Brief and shows a resolved command separately using `ToolCommandSection` and
`ToolDetailSheet`, including shell highlighting and conversation font sizing.
Missing tool evidence leaves only the Brief; descriptions are never guessed to be
commands. This is a render-time association and does not rewrite stored history.
The brief and activity share one vertical scroller.

State comes from `run.snapshot.state` when present; the legacy `status` cannot
say cancelled or unknown. `unknown` means Lody lost sight of the run, so the
group never waits on it. A run whose provider streams nothing says so rather
than looking stalled, and `outputIncomplete` is stated under what arrived. Stored
run history renders whatever the machine's state; only Stop waits on
`machineSupportsSubagentEvents` and the run's `support.cancel`. Behaviour is
pinned by `tests/subagent-task-panel.test.tsx` and shown by
`SubagentTaskPanel.stories.tsx`.

The dialog is capped (`min(760px, 85dvh)`) and scrolls its body with the app's
`scrollbar-pro` skin. On mobile the session lives in a Vaul drawer, and a body
portal is outside that drawer's modal boundary: its scroll lock ate every touch
scroll and a sideways swipe dragged the session away. So inside a
`[data-vaul-drawer]` the dialog mounts in the drawer, `data-vaul-no-drag`,
with a no-drag layer over its backdrop (`InMobileDrawer` story).

The Loro conversation view carries display-only task metadata and a bounded latest
step, not every child transcript. The task's non-enumerable `history` capability
reads one exact owned run only after its detail mounts. Activity shows loading or
retry until that read completes; a preview must never masquerade as the full run.
Changing the selected task or closing the dialog discards late results and releases
the full body. Static shares and other readers without this capability keep their
already complete task data. Export/copy/replay use authoritative full readers.

## Creation progress

`created-session-operation-card.tsx` owns each navigable target card and its title
subscription; `view.tsx` renders progress and completion rows. Both `session_create*`
and `session_chat*` Operations maintain a stable `operation_progress` row after target
materialization and update it in place, so a long-running target is reachable before
its Operation completes. Status comes from the originating Operation's target Turn, not
later Session activity. Creation completion rows linked by `progressMessageId` show a
summary without creating a second set of cards; `session_chat*` completions never link
`progressMessageId` and retain `OperationReplyCard` (with reply preview and full-reply
dialog). Older histories without progress rows retain successful-target cards.

`created-session-list.tsx` uses the Subagent Task panel surface and ruled rows,
with leading status marks and no repeated “Session created” labels. Create panels use
`GitBranchPlus` with child-session counts (`data-created-session-list`); chat panels use
`MessageSquare` with sent-message counts (`data-sent-message-list`) and announce the
initial `created` status as “Sent”. The header reports the total and expands/collapses
lists longer than five rows; the default viewport holds five compact rows with internal
scrolling. Expanded lists retain the Subagent Task panel’s 22rem height cap and internal
scrollbar. Controls use `@lody/ui`.
`buildChatVirtualRows` combines consecutive pure session-activity records (create and
chat progress, including separate MCP calls, and parent-side `session_settled` notices)
under the first record's key; a different message or an unhydrated turn ends the group.
`session-activity-panel.tsx` keeps a single-kind group in its standalone panel. A group
mixing kinds (e.g. send then settle) renders as one card with one row per target
Session in first-appearance order, so the same Session is never listed twice: the
header joins the per-kind counts; a settled Session's mark is the green settled check,
otherwise the mark shows its latest create/chat status, and a deferred settle shows its
label after the title. The trailing slot holds only the agent, so every column lines up
across rows. Past five rows the list scrolls inside the card. The row retains its final turn index so visible
range reporting keeps every grouped turn hydrated. Failure summaries
remain outside the bounded card list, and card navigation/title/status remain live.
Message-selection mode keeps original rows so each selected id matches one record.
Completion summaries aggregate the original item results: all-failed batches show
failure, all-cancelled batches show cancellation, and mixed outcomes show counts.
Progress deduplication hides duplicate creation cards without removing successes from those
counts. A result envelope alone does not imply successful work.
See the [decision note](../../../../../.agents/notes/implemented/feature/2026-10-11-created-session-list.md).

Coverage: `SessionRelationCard.stories.tsx`, `tests/session-relation-card.test.tsx`,
and CLI `tests/operation-progress-history.test.ts`. The latter uses real Loro Mirror
validation and snapshot reloads, because schema-free document fakes cannot detect
a missing persisted-history message variant.

`settled-session-list.tsx` renders `system_notice` (`name: "session_settled"`) records
written by MCP `lody_session_manage(action="settle")`. In the calling conversation,
settled child targets render in a Subagent Task-style panel with a green `CheckCircle2`
header, clean title + agent/role rows (no per-row checkmarks, but an empty mark column
so titles share the rail of the header text and of sent/created rows; optional deferred
label), and a centered bottom "Show more" / "Show less" disclosure row when more than
five targets are present.
In a settled child conversation (`sourceSession` present) or self-settle, it renders an
inline dashed divider notice with clickable parent navigation and ellipsis truncation.

## Native text selection

[`use-conversation-text-selection.ts`](../../hooks/use-conversation-text-selection.ts)
owns native range retention, history leases, and incomplete-copy protection.
`view.tsx` supplies stable row identities, `keepMounted`, folding snapshots, and
follow suppression; `markdown-renderer.tsx` holds selected prose presentation.
Session data and action controls continue updating. This is independent of
`message-selection.tsx`, which selects messages for image sharing.

The [composer](../../ui/mention/README.md) and user bubble hide the `> ` prefix.
The display source ends a quote at the first unmarked line so the following
question stays outside it. Copy and search use the original Markdown. Typed
quotes carry no source link.

The chat quote action floats above the first visible selected line on desktop,
centered on that line, and stays beneath modal backdrops and panels. It measures
its rendered size, flips below the selection when there is no room above, and
stays inside the conversation and safe viewport bounds. On touch browsers it
docks at the bottom edge of the message area to stay clear of the OS selection
callout; in Capacitor native shells (`lodySelectionMenu` on iOS,
`LodySelectionMenu` on Android) it injects Quote directly into the OS selection
menu and hides the web floating button. A
continuous selection may span text rows of the same turn when every intervening
row is mounted and contains quoteable text. Other cross-region selections request
separate quotes rather than capturing an incomplete or unrelated interval. The
[multi-row quote note](../../../../../.agents/notes/implemented/bug-fix/2026-11-04-multi-row-message-quotes.md)
records the boundary and its trade-off. `message-quote-markdown.ts` converts the
selected rendered content to a Markdown snapshot, preserving supported formatting,
code lines and math source for the preview and Agent-bound text. It reconstructs
Markdown from rendered content; it does not promise byte-identical source syntax.
Clicking Quote inserts directly at the composer's last used caret and returns focus
there. Questions are typed in the main composer. Its height follows the committed
editor layout; after reaching the row limit, internal scrolling keeps the caret
visible. Clicking a sent quote chip reverse-matches earlier turns via
`message-quote-navigation.ts`, expands folded work or collapsed user text when
needed, scrolls to the original passage and highlights it transiently (via CSS
Custom Highlight API with a block-level fallback), opening a read-only Markdown
snapshot dialog/drawer only when the origin is absent. `Chat/MessageQuotes`
includes caret/growth and scrollable-draft stories.

While a quote is in the composer draft, `quote-draft-highlight.ts` paints its source
passage through the CSS Custom Highlight API, leaving message DOM, selection and copy
untouched; a quoted formula is painted as one box through a data attribute. The draft is
the only state: each quote atom carries the message, text items and character positions it
was selected at (`lib/quote-source.ts`), so removing, undoing, sending or restoring the
draft updates the highlight with it. The source is stored with the local draft and never
sent. Text that no longer matches its position is highlighted only when it occurs once in
that item; browsers without the API, and quotes restored from a sent or queued message,
show no highlight. Clicking a draft quote uses the same navigator: `resolveQuoteSource`
goes to the recorded position, loading that turn if needed, and searches for the text only
when there is no position or its message is gone. Keep the two lookups separate: positions
count rendered characters exactly, while the text search matches Markdown loosely.

The [decision note](../../../../../.agents/notes/implemented/bug-fix/2026-09-20-conversation-text-selection.md)
records lifecycle, alternatives, and platform verification limits.

## Message authors

`message-author-identity.tsx` renders frozen Agent/Role identity in input avatars.
Assistant replies do not show an author identity entry or its popover. It reads no catalogs or source documents. When session navigation is available, `view.tsx` also renders an inline source-conversation return link in the user message metadata row using the cached session title (or the generic source label). Human profiles remain
in `view.tsx`, shared by `PendingMessageRow` and `UserMessageRowView` across local send, attachment preparation and hydrated history, and gated on multi-member workspaces ([human sender identity](../../../../../.agents/notes/implemented/feature/2026-09-08-chat-sender-identity.md)); execution controls continue to describe the receiving turn. The
[identity contract](../../../../../specs/message-author-identity.md) defines capture,
recovery and legacy behavior.

## Completed work batches

Render `operation_completion_batch` as one result group with total count and delivery
uncertainty. Its bounded member preview reuses existing completion/creation cards and
`progressMessageId` deduplication. Rendering is passive: it never resumes a session or
reads every omitted result. The `CompletedWorkBatch` story covers the uncertain state.

Hide success receipts with no remaining concrete cards, including creation results
already represented by progress. Hide their entire batch row when every member is
present and hidden. Preserve concrete session cards, failure/cancellation details,
unknown delivery and headers for omitted preview members. This is presentation-only;
history and model delivery retain the original results.

## Connector setup cards

The CLI persists the preset GenUI template and connection context. Each client
resolves `lody.connectorCopy` lazily from [its label map](./genui/connector-card-copy.ts)
in the current language. Only strings enter the evaluation scope. Language changes
refresh derived labels without replacing form state. Editable defaults use a null
state until the first edit so user input survives language changes.
