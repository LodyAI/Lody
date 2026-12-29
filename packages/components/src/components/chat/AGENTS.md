# components/chat

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Index and rationale: [README.md](README.md).

## Composer and selectors

- `attachment-add-menu.tsx` owns the single composer "+" menu and per-turn MCP
  selection (`ChatComposer mcp` → `AttachmentAddMenuMcp`) and Schedule send.
  MCP uses a desktop hover submenu or a touch panel on the same surface with a
  back row. Toggling keeps it open; an empty catalog hides the entry.
- Desktop project pickers use DropdownMenu with local/GitHub/GitLab projects by recency.
  Pin no-project/add-local/connect-GitHub/add-GitLab actions; mount at most 20 rows (most
  recent if empty, first matches from all options if searching). Scope order:
  machine → project → worktree/branch. Direct local sessions neither render nor
  pass a branch; local worktrees and GitHub/GitLab sessions keep theirs. GitHub projects
  are machine-independent. Machine changes filter local projects/configs and GitLab projects and clear
  incompatible local or GitLab selections without replacement. Keep mobile pickers independent.
- Selected GitLab projects pin machine and agent resolution (including startup
  fallback) and mirror `context=gitlab` with `baseUrl` and `machine` when the URL
  names a selection. Settings removal clears a selected GitLab repo only after it
  was observed in that device cache scope, never wiping a URL/sidebar-selected repo.
- Single-member workspaces pass no project-sharing state. Otherwise local project
  options and the selected desktop trigger show only effective `Private`; hide Team
  and unresolved states. Effective access is `machine.sharedWithTeam &&
project.sharedWithTeam`. The selected Private segment opens `ProjectShareDialog`;
  its project share mutation also shares the machine atomically. Use
  `useConvexErrorMessage` for failures (auth recovery, no raw Convex toast).
  GitHub options have no access badge. A desktop machine option is local only when
  its value equals `visibleLocalMachineId`, never by ownership or Private access.
- The sharing-review landing notice has two distinct durable actions: dismissal
  keeps the current source revision quiet, while "Don't remind me again"
  suppresses that user's notice for the workspace across future revisions. The
  composer notice concerns only the selected machine and projects the user owns;
  unrelated private resources remain in the workspace Inbox review.
- Composer uses the DS card material without a border; its textarea is bare
  inside that surface (no focus ring), which owns the accent drop ring during
  attachment drag-and-drop. Shared material lives in `chat/composer-surface.ts`;
  the info bar uses the region rung.
- Desktop footer order: run config → permission → usage. Provider interaction mode
  belongs inside run config; the standalone button is explicit permission mode,
  falling back to legacy ACP modes. Plus / model / mode share `gap-x-1.5`; when
  labels hide (`@max-[280px]/composer-face`) the two triggers are 28px squares
  matching the plus hit box, and lucide mode/model glyphs use stroke 1.5. Mobile
  new-chat and in-session composers share `MobileSessionRunConfig` face + sheet,
  with adjacent usage; see [mobile rules](../mobile/AGENTS.md). Never restore
  separate model/thinking chips or below-composer agent/permission rows. Usage
  reads the selected agent's Machine Flock subscription limits; hide it for
  custom or environment-overridden providers.
- Desktop "Recently used" (`lib/recent-run-configs.ts`) is device-local localStorage
  history per workspace, recorded on accepted manual sends, never on setting changes.
  Rows offer the entire agent/model/config combination, filter by selected machine,
  and exclude the current combination. Apply the agent first; wait for
  `appliedTargetKey` in `use-acp-session-config-selection.ts` to name it before
  applying model/options.
- Every landing branch exposes ONE unfiltered hidden file input and one
  `onAttachmentAddClick`; selected files are split by MIME into the image and file
  draft hooks, exactly like paste and drop.
- Paste routes through `selectPastedClipboardFiles`: clipboard text beats an image
  the source app rendered beside it (unnamed or `image.<ext>`); named images and
  non-image files still attach. Contract:
  [paste precedence](../../../../../specs/composer-paste-precedence.md).

## Invariants

- My Tasks and personal summaries filter by session assignment (`userId`) only.
  Machine ownership preserves access and management independently of that filter.

- A landing selection follows the machine the user chose, not presence. Liveness may
  replace a restored selection only once per landing mount, when a synced room first
  reports its machine offline; that fallback stays out of stored defaults and returns
  to the remembered target when it comes back. Afterwards an offline selection stays
  selected and marked, only a definite `offline` blocks send, and `unknown` proceeds.
  [Decision](../../../../../.agents/notes/implemented/bug-fix/2026-11-05-landing-selection-presence-churn.md).
- The chat-route URL declares selection, never one-shot event nonces. Once it names
  a selection, mirror composer steering through desktop `onSelectionUrlSync` using
  replace (incomplete selection → empty search). Plain `/chat` stays plain; restored
  defaults/auto-selection never rewrite it. Mobile keeps base context with no callback.
- `use-chat-landing-draft-session.ts` owns the landing's reserved session id, and
  images, files, and `startSession({ sessionId }, firstTurn)`
  MUST consume that same identity. Attachment hooks never reset it independently;
  reset only after a full draft clear. Submit blocks while `hasBlockingImages` or
  `hasBlockingFiles`.
- Key the whole landing draft with `buildChatLandingDraftKey` using the workspace SLUG,
  not its initially unresolved id. Persist prompt/pasted text/mentions through
  localStorage; workspace windows are peers and MUST NOT select draft persistence by
  window launch relationship. Keep the reserved session id, attachments, and
  unsent run-config edits in module-level atoms. Route unmount preserves them;
  clear only on explicit removal, accepted submit, embedded unmount, or logout.
- An embedded landing (`ChatLanding embedding`, Today's "Convert to task") keys its draft
  with `buildChatLandingSurfaceDraftKey`, never the page's key, and releases that whole
  draft when it unmounts. It hands the accepted session to its host instead of navigating.
- Every new-chat entry point within a workspace reuses that one landing draft. Project
  selection may change, but navigation MUST NOT clear or replace Composer content;
  only an accepted submit or an explicit user removal may release draft resources.
- Submit immediately hides and disables the visible landing draft but preserves
  its controlled text, attachment resources, and reserved session id until
  `startSession` accepts. Failure must reveal the unchanged draft; only acceptance
  may clear resources or reset the reserved id. The accepted history entry is
  direct-authored into the renderer's own session store.
- The landing never warms an agent for a draft: the machine starts ACP and the
  worktree when the first turn is dispatched. Do not reintroduce `session/prepare`
  ([decision](../../../../../.agents/notes/implemented/simplification/2026-10-16-remove-draft-session-preparation.md)).
- `chat-landing-view.tsx` renders `ChatComposer`; stateful loading stays in
  `chat-landing.tsx`, session-mention drop handling in the view. Paint the page-level
  `ConversationDropOverlay` when sidebar drag starts, before `dragenter`. Desktop
  only: mobile passes the handle but installs no HTML5 drop target. A dropped folder
  takes the same handle and becomes a `@<absolute path>` mention, never an upload.
- Apply `select-none` to composer dropdown/toggle chrome: top/footer selectors,
  bottom bar, ACP booleans, Workdir/agent/model/branch triggers, mobile inline
  triggers, and option rows. Keep prompt, pasted-text editor, and picker search
  selectable/editable; they must not inherit broad `select-none`.
- Desktop composer/landing menu selections return focus to the prompt
  (`[data-keyboard-nav="composer"]`), never the trigger. Use `lib/menu-focus.ts`
  through `ui/dropdown-menu` and `OptionSelector`, including keep-open run-config
  selections (`event.preventDefault`).
- Desktop landing's machine/project/branch menus always open upward with collision
  flipping disabled. Their top-row labels and glyphs, including disabled branch
  state, share the same neutral foreground level.
- The ACP provider cycle command uses the same single-machine scope as the visible
  provider menu. Never cycle all workspace configs while retaining the old machine id.
- Home starts folded; Now/Week is local. Stage-fit Now priorities; keep Week
  tiles hand-placed, empty-safe. Honor reduced motion.
  [Contract](../../../../../.agents/notes/implemented/feature/2026-10-16-home-week-tiles.md).
- Mobile composer pickers rely on `MobileInlinePicker` plus
  `MobileInlinePickerRowSlot` so dropdown panels project to a full-row slot,
  never resizing a narrow footer chip.
- Keep raw local Git, Machine RPC, and Streams failures out of landing status copy;
  retain them for submit blocking, telemetry, logging, and scoped retry. Status copy
  is for actionable validation and selected-machine project guidance.
- Chat Landing must not initiate ACP capability probes: startup refresh lives in
  the workspace runtime and explicit probes in settings/onboarding. Do not render
  their spinner, download progress, or ready state in the landing composer.
