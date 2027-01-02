# Product surfaces

Binding rules live in [AGENTS.md](AGENTS.md); this index explains ownership.
Child directories such as `sessions/`, `mobile/`, `chat/`, and `archive/` own their scoped rules.

| Area                | Entry points                                                                                                                                   | Responsibility                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Sidebar             | [`loro-sidebar.tsx`](loro-sidebar.tsx), [`session-list.tsx`](session-list.tsx)                                                                 | Organizes workspace and session navigation.                      |
| Desktop layout      | [`web-workspace-layout.tsx`](web-workspace-layout.tsx), [`sidebar-update-banner.tsx`](sidebar-update-banner.tsx)                               | Owns the shell's safe areas and update notice.                   |
| Startup             | [`boot-navigate.tsx`](boot-navigate.tsx), [`preloaded-main-layout.tsx`](preloaded-main-layout.tsx)                                             | Retains the boot shell during redirects and layout code loading. |
| Provider readiness  | [`shared/agent-readiness-mark.tsx`](shared/agent-readiness-mark.tsx)                                                                           | Draws setup state across settings and onboarding.                |
| Shared cues         | [`shared/`](shared/)                                                                                                                           | Draws cross-surface drop, run-config, and transport cues.        |
| Session controls    | [`shared/workdir-mode-selector.tsx`](shared/workdir-mode-selector.tsx), [`shared/session-relation-card.tsx`](shared/session-relation-card.tsx) | Selects workdir mode and navigates session provenance.           |
| Conversation access | [`session-sharing.tsx`](session-sharing.tsx), [`sharing/`](sharing/)                                                                           | Presents team visibility and static sharing controls.            |

## Workspace code warm-up

After the workspace is ready, Web and the main Electron window [warm UI code](workspace-code-warmup.ts) one import per idle turn. Lazy page modules come from the [router](../lib/workspace-route-code.ts). The [surface list](workspace-surface-code.ts) selects independently split controls for each layout. Web also preloads Monaco, Office and PDF viewers. Electron loads these bundled viewers from disk on first use to keep their code out of chat-only windows. Warming code does not navigate, run route data loaders or mount the features. User navigation does not wait for the queue.

## About notices

[`settings/open-source-attributions-dialog.tsx`](settings/open-source-attributions-dialog.tsx)
keeps its heading outside one scrolling body containing the summary and both
notice groups. The height-capped ScrollArea is a flex column, and its viewport
can shrink to fit the dialog's available height. This keeps the last notice
reachable even when summary cards stack in a short window. See the
[scrolling fix](../../../../.agents/notes/implemented/bug-fix/2026-10-15-open-source-notices-scroll.md).

## Sidebar and session rows

Machine-section ordering uses [`sidebar-machine-order.ts`](sidebar-machine-order.ts)
and the presentation identity in [`local-probe.ts`](../atoms/local-probe.ts).
CLI outages preserve the known desktop machine's position; local actions still
use the live identity. See the [ordering Spec](../../../../specs/sidebar-project-ordering.md).

The sidebar spans `loro-sidebar.tsx`, `loro-app-sidebar.tsx`, `session-list.tsx`, and
`sidebar-*.tsx`. `sessions/session-list-rows.ts` resolves row relationships, while
`lib/session-opened-by-tree.ts` builds the presentation tree.

Opening a desktop session row's menu immediately dismisses its hover card.
The card stays hidden while the menu or a submenu is open.

Header controls (`sidebar-history-controls.tsx`) use the local `CuidaSidebarExpandOutline`
SVG for the sidebar toggle and Lucide `ChevronLeft` / `ChevronRight` for history
navigation, in 16px boxes. Every page header that offers to show a hidden sidebar
(conversation, new chat, Today, Archive, Schedules) renders these same controls.
Cuida's source and Apache-2.0 license are retained beside the icon component.

The Add folder and view controls use Lucide `FolderPlus` and `SlidersHorizontal`
with 16px boxes and a 1.5 stroke width. Section-header actions use the `mini`
ghost Button: 24px square, 6px corner radius, and shared colors and hover treatment.
The filter accepts `triggerSize` so callers use the Button size contract rather than
overriding its dimensions with CSS.

Section headers stick to the top while their rows scroll, with project folders and
repositories pinned directly below them, and the next section's header pushes them out, per the
[sidebar section scrolling Spec](../../../../specs/sidebar-section-scrolling.md);
the [sticky header note](../../../../.agents/notes/implemented/feature/2026-12-02-sticky-sidebar-section-headers.md)
explains why each header must be a direct child of its section's container.

GitHub repository groups and local project folders both expose a desktop drag handle.
Their orders are persisted per workspace; local project keys also include the owning
machine so projects from different devices cannot collide. See the
[sidebar project ordering Spec](../../../../specs/sidebar-project-ordering.md).

[Sidebar relationship rationale](../../../../.agents/docs/components-sidebar-session-tree.md)
explains why exact opener navigation and root-row indentation use separate ids.
A child Tab may open an independent Session: the row sits under the root, but its
navigation must still return to the precise creating Tab.

Updated organize mode is a flat mixed-recency list; Status uses the same rows
split into status groups. Unlike Workspace mode, neither includes per-repository
collapse/reorder groups, project headers with rename/remove, per-group new-session
buttons, or Repositories / Local Projects section headers. Users who need
that structure select Workspace through the sidebar filter popover;
`sidebar-state.sidebarOrganizeModeAtom` persists the choice. Individual session
actions remain available in every mode: rename, pin, archive, copy URL, copy
branch, and open PR. [`loro-sidebar.tsx`](loro-sidebar.tsx) passes these actions
to the corresponding row lists.

The sidebar filter menu is one flat list: the View, Tasks, and (when a workspace has
two or more online or session-bearing machines) Machine pickers open submenus that
carry the current value beside their labels. Machine selections persist per workspace
(`taskMachineSelectionAtom`), auto-prune removed machines, narrow every organize mode
and pinned section (counting hidden pinned rows under `scopeHiddenCounts`), and render
a clearable `SidebarMachineFilterBar` above the desktop list beside
`SidebarOwnerFilterBar`. Each second-line segment has a switch row —
`Show Project` (folder / muted GitHub owner mark + project name) and
`Show Branch`. Both switches are persistent content preferences and stay
interactive in every organize mode — each segment appears on the rows that
carry it, and the Workspace branch/time line collapses entirely when the
branch switch is off. In the Project (Workspace) view a third switch, `Hide
Empty Projects` (`sidebarHideEmptyProjectsAtom`, on by default), renders only
while that view is active: on, a project is listed only while it has Session
rows after per-conversation section placement and opener placement, and an emptied machine
section is hidden unless it still holds a multi-repository project with
conversations; off, every registered project under each machine stays listed.
The selection lives in `selectVisibleLocalProjectSections`
(`lib/project-group-placement.ts`); multi-repository projects that run anywhere
sit with the GitHub repositories and stay listed only while they have
conversations, whatever the switch says. A machine with no registered folder still
gets a section when repository conversations run on it (a Cloud Machine usually
does), listing those repositories under its name; `partitionRepoSessionsByMachine`
files each opener tree by the machine its top row runs on. A machine that has
registered folders keeps its repository conversations in the shared repository
section, so the switch never moves a conversation between sections. Under
`Actions`, `Mark all as read`
closes the menu, writes a read receipt for every unread row in the current task
scope across all organize modes (including local projects, woken snoozes, open
child Tabs, and collapsed groups), and stays disabled while nothing is unread.
Attached sub-conversations leave unread indicators and actions to their parent,
even when folded. They still show pending approvals, running work and failures.
Detaching restores independent unread status using the existing read receipt.

On desktop, hovering a section header or focusing its **…** button reveals the
section menu (`sidebar-section-menu.tsx`). Its **Mark all as read** uses the same
receipts, restricted to the section after filtering and before collapse or preview
limits. Project, repository and pin section menus keep their existing actions.
Each organize mode ends with Later (when non-empty) and Settled (even at zero). The hover shortcut is Settle on active rows and Archive in Settled. Partition conversations before building each section’s tree.

In every organize mode, **Settled → Archive** targets manageable conversations in
that section, either all or those settled strictly more than 30 or 7 days ago.
The archive path checks each conversation's current settlement and Tab activity
again before writing. Independently opened conversations qualify separately.

A new or unset branch preference
starts off; a previously saved choice is preserved. See the [default decision](../../../../.agents/notes/implemented/feature/2026-10-19-sidebar-branch-details-off-by-default.md).
GitHub owner marks keep their original colors at a fixed
60% opacity in every row state. Nested opened Sessions stay one title line so
the tree trunk still meets. Workspace-mode Pinned omits the project line.
Decisions:
[project context](../../../../.agents/notes/implemented/feature/2026-09-20-sidebar-updated-project-context.md),
[display preference](../../../../.agents/notes/implemented/feature/2026-09-20-sidebar-updated-project-display-preference.md),
and [details group](../../../../.agents/notes/implemented/feature/2026-10-18-sidebar-row-details-group.md).

## Workspace sheets

Mobile workspace creation and deletion use the Vaul-backed
[`DrawerDescription`](../ui/drawer.tsx)'s optional physical `fontSize` to keep their
0.78rem copy. Omitting it retains the description's original default; caller and
slotted-child styles keep precedence. The sheet still owns validation, pending
state and keyboard handling.

Status organize mode lists the same rows as Updated below the Pinned area, in the
Focus, Later and Settled tiers of the [Status view Spec](../../../../specs/sidebar-status-view.md).
The shared Status view in `packages/shared/src/status-view/` decides each row's tier,
order and opened-by nesting and plans every Status and pin-section write;
`buildSidebarUpdatedBuckets` renders the layout's tiers in layout order for both the
renderer and keyboard navigation (Workspace and Updated extract snoozed rows into a
collapsed Later section when non-empty ahead of the collapsed Settled section;
`lib/sidebar-status-group.ts` picks the idle rows), and `hooks/use-session-actions.ts` performs the planned writes. Focus stays
mounted while empty as a drop target, only Settled folds behind Show all, and tier
collapse and Show all share Updated's persisted per-bucket maps. Members who cannot
write shared state (an encrypted workspace's Guest, a read-only membership) are not
offered Status actions or section management (`hooks/use-status-view-writable.ts`). A
drop the planner refuses because it would reorder conversations the member cannot manage
snaps back with a notice rather than silently. `lib/status-view-state.ts` turns a drop slot
into the neighbor the planner takes, for the sidebar and the Storybook playgrounds alike.

## Entry points and layout

- Add folder on this computer opens the system's own dialog on desktop
  (`local-projects/use-system-folder-picker.ts`), skipping the machine list when there is
  no other machine to choose. Every other machine is browsed in
  `local-projects/remote-file-explorer.tsx`: one click selects, two open, and Add takes
  the selected folder or else the open one. Favorites are a preference of the device,
  stored per machine (`atoms/folder-favorites.ts`); mobile shares them as chips.
  `path-field.tsx` is its address bar as text: it completes folder names, reading other
  folders through `listFolder` without moving the listing. The explorer claims its
  shortcuts with `useKeyScope`, since the app binds the same keys to the page behind it.
- Remote Add folder: `local-projects/use-remote-directory-picker.ts` owns navigation,
  creation and registration state. `remote-directory-new-folder-control.tsx` holds the
  action and name field both layouts use: desktop names the folder in a list row, mobile
  in a footer form, and only when the target advertises `localProjectCreateDirectory`. Creation enters the new directory; Add registers it
  separately. Errors preserve the name, and pending operations cannot be repeated.
  [Decision and verification](../../../../.agents/notes/implemented/feature/2026-10-14-remote-directory-creation.md).

- [Startup assets](startup-assets.tsx) reports a required layout import failure
  only when its fallback commits. Desktop signals readiness in the workspace
  shell. Mobile waits for its layout and, on stack routes, the visible stack.
  [Recovery ownership](../../../../.agents/notes/implemented/architecture/2026-12-14-workspace-startup-imports.md)
  explains why the same layout import can be optional during warm-up.

- Entry and workspace-gate redirects use `BootNavigate` to hint target geometry;
  `PreloadedMainLayout` owns the boot-shell Suspense fallback. Inside `RootOutlet`'s
  error boundary, `BootShellBoundary` supplies live route/sidebar/viewport state and
  router `state.isLoading || state.status === 'pending'` to one persistent frame:
  `isLoading` alone can clear before the pending match renders. Committed gates own its
  path and status; if Suspense cleans up the outgoing owner, pending navigation
  retains the last committed presentation. With no owners and navigation settled,
  the provider releases the frame and clears that memory so later session navigation
  cannot revive it. Static BootShell and `WorkspaceCard`
  share frame geometry. Desktop web headers share the macOS row geometry across the
  card rim; see [header alignment](../../../../.agents/notes/implemented/bug-fix/2026-10-29-web-header-alignment.md).
  `DocumentStyle` replaces the inline first-paint sheet
  after commit and keeps live CSS mutable during updates; React's immutable
  `style href` resources cannot own it. The card's content `LoadingPlaceholder` retains the
  same mark while workspace data resolves. See [startup intent](../../../../specs/app-startup-landing.md),
  the [first-paint decision](../../../../.agents/notes/implemented/feature/2026-09-26-boot-shell-first-paint.md),
  and its [layout-handoff follow-up](../../../../.agents/notes/implemented/feature/2026-10-19-boot-shell-layout-handoff.md).

- In desktop Bot mode, the fixed 66px navigation rail sits beside a secondary
  list that defaults to its 240px minimum width. The frame owns the 34px toolbar so Back
  and Forward stay put across pages and list transitions. The list toggle stays visible
  in Bot and Sessions. The Sessions list keeps its direct New chat row at the top; the
  circled plus appears only with the list open and shares a menu across Bot and Sessions,
  including New chat, Bot and provider setup, folder import on desktop, and
  invitations and GitHub connections where supported. The bottom rail holds
  Search, Help and the workspace switcher with Archive and Settings. The current
  cloud workspace shows its plan and member count when available.
  Full-page destinations hide the list. On macOS the native
  window buttons sit inside the rail with 3px gaps and 6px side insets. Pinned Today leads the list and shares
  its top row with the fixed navigation controls. The list then starts at its first item.
  Pinned Today, the list,
  main page and side panel share one rounded frame, inset 5px from the top,
  right and bottom. Pane backgrounds meet directly without a rim or divider.
- Without the rail, the sidebar footer contains Help (`?`), Archive, Settings, in that order. Help retains the
  documentation, GitHub repository, community, GitHub Issues feedback, and bug-report menu.
  Desktop Help opens to the right of its button with bottom edges aligned; mobile Help opens upward.
  Archive is a direct
  button and becomes the return action while open. On desktop, a downloaded update
  replaces Help via `footerLeadingAction` with the persistent blue restart button
  (even after dismissing the floating banner); mobile always keeps Help. Desktop controls are 28px and use
  the navigation rows' ink and fills (`sidebarSurface.iconButton`, shared with the
  header's icon buttons); mobile actions retain their touch targets. See the
  [footer Spec](../../../../specs/sidebar-footer.md).

- [Zen layout](../../../../specs/zen-layout.md): `AppCommands` dispatches the shared
  layout action; the mounted desktop Session publishes its right-panel controls.

- Without the rail, Sidebar Search, immediately below New Chat, opens the shared command palette
  through `lib/commands/palette-state.ts`; see the [sidebar search note](../../../../.agents/notes/implemented/feature/2026-09-11-sidebar-search.md).
- Chat landing: `chat/chat-landing.tsx`.
- Desktop Settings: [`settings/desktop-settings-modal.tsx`](settings/desktop-settings-modal.tsx)
  collapses its sidebar to an icon rail when the panel is at most 720px wide:
  same rows and selection, labels and group headings fold away, and each icon
  keeps an accessible name and a hover tooltip. The page and its editors stay
  mounted through resizing; header actions wrap within the pane. [Decision and
  verification](../../../../.agents/notes/implemented/bug-fix/2026-10-01-narrow-settings-panel.md).
- Machine settings' connected Agent badges in
  [`settings/my-machine-connected-resources.tsx`](settings/my-machine-connected-resources.tsx)
  use the shared `AgentIcon`, including provider-brand inference and custom/unknown
  Agent fallbacks, in the Badge's leading icon slot.
- GitHub personal identity authorization stays available in cloud-capable native
  clients: Authorize opens the current workspace's `/settings/github` on
  `VITE_SITE_URL` (default `https://lody.ai`) in the external browser. Complete
  account linking there with the same Lody account; the client's reactive settings
  query reflects completion. Browser settings keep their existing OAuth flow.
- Login page: `login-page.tsx` is an inset dithered visual
  (`login-dither-visual.tsx`, WebGL, theme-coloured, reduced-motion aware) beside an
  anchored sign-in column; on narrow screens the visual stacks on top and folds
  away for the email form. The header and legal notice stay mounted in ordinary
  CSS flow. `login-view-slot.tsx` keeps the OAuth and email panels mounted in a
  clipped horizontal track; one MotionValue drives translation and interpolated
  intrinsic height together. Email sign-in and sign-up reuse the same form and
  input elements. Only the name and forgot-password rows expand or contract,
  with the viewport following their flow height in the same frame. Switching
  never fades the form or scales its controls. Reversals start from current
  numeric values, offscreen panels are inert and excluded from accessibility,
  and email focuses after the slide completes without scrolling. Reduced motion
  commits directly. Providers are one group of equal secondary buttons; the
  method this device last completed is marked "Last used" via
  `lib/last-login-method.ts`, written only on a completed sign-in.
  [Decision](../../../../.agents/notes/implemented/feature/2026-10-17-login-inset-visual-last-used.md),
  [retained sign-up transition fix](../../../../.agents/notes/implemented/bug-fix/2026-10-18-login-view-switching.md).
- Browser desktop sign-in handoff: `login-page.tsx` under `?client_id=electron`,
  the page the desktop app opens in the system browser. A desktop sign-out leaves
  this browser signed in as the previous account, so the page names that account
  and transfers it only on an explicit choice, keeps the attempt's
  `state`/`code_challenge` when the user switches accounts, discards a transfer
  that lands after the switch, and renders the `lody://auth/callback` URL as a link
  beside the automatic navigation — a browser that refuses a custom-scheme
  navigation reports nothing back, so the link must already be on screen.
  [Decision](../../../../.agents/notes/implemented/bug-fix/2026-09-15-electron-browser-signin-account-choice.md).
  The post-transfer Storybook states mount the real LoginPage in a same-origin
  sandboxed iframe that blocks custom-protocol launch while the trusted fixture
  keeps its sandbox intact. It is not an isolation boundary for hostile scripts.
  Manual link activation is recorded without opening external software; these
  states cover UI, not OS handoff.
- Desktop update prompt: `sidebar-update-banner.tsx` owns
  `SidebarUpdateBanner`, `SidebarUpdateReadyButton`, and
  `useSidebarDesktopUpdate` alongside `update-changelog-dialog.tsx`, driven by
  the discriminated-union selectors in `lib/electron-update-banner.ts` and the
  shared `useElectronUpdater` room in `hooks/use-electron-updater-state.ts`.
- Desktop safe areas: `web-workspace-layout.tsx` and
  `getWebWorkspaceLayoutRootClassName`. The iPad native shell renders the desktop
  layout (`detectAppDeviceClass()` is `tablet`, viewport >= 768) with
  `viewport-fit=cover`, which is why desktop top/side padding also matters there.
  The composer owns its bottom edge; a global bottom inset would double-pad it.
  [`workspace-layout-utils.ts`](workspace-layout-utils.ts) owns the shared StyleX
  root/content classes and the element-local safe-area and native-keyboard readers.
  The root helper defaults to the page surface; the main workspace explicitly
  selects `surface: 'sidebar'`, choosing one background in the same StyleX
  composition. Settings and existing default callers keep the page surface.
  The persistent
  [`workspace inset browser suite`](../../tests/e2e/workspace-layout-insets.spec.ts)
  checks the real composer fixtures, local inset readers, natural keyboard-padding
  transition, focus and draft retention against a running Storybook build.
- Sidebar toggle: `WebWorkspaceLayout` retains the full-width sidebar, commits
  its flex `marginRight` declaratively in one layout pass, and slides only the
  sidebar `transform` over 220 ms on the GPU compositor (reduced motion applies
  immediately). Native `transitionstart` / `transitionend` / `transitioncancel`
  listeners attached through the sidebar ref callback drive
  `sidebar-layout-transition.ts` without effect-owned DOM mutations so
  `WorkingGrid` pauses WAAPI compositor layers and `EngineConversationScroller` /
  `DesktopComposerFooterStrip` defer per-frame resize reactions until the slide
  settles; `SidebarVisibilityGate` pauses sidebar-only sources while hidden, and
  page roots isolate hidden-sidebar controls in leaf subscribers. Compact
  navigation uses [`CompactNavigationDialog`](compact-navigation-dialog.tsx) for
  focus containment, nested dismissal and return focus; its content scope is inert
  while open. See [desktop layout intent](../../../../specs/desktop-windows.md).
  Compact
  presentation and settings navigation can still remount it: `LoroSidebar` saves
  its viewport offset by workspace in `atoms/sidebar-state.ts` and restores it
  before paint. [Decision](../../../../.agents/notes/implemented/bug-fix/2026-09-26-sidebar-content-width-animation.md).
- On wide mobile Web layouts, the workspace shows a centered 44 px grab target at
  the sidebar seam. Dragging it or focusing the separator and using Left/Right
  changes the saved width within 180–420 px. The desktop sidebar minimum is
  240 px. The boot shell uses the same limits.

## Provider readiness

[`shared/agent-readiness-mark.tsx`](shared/agent-readiness-mark.tsx) draws the
provider's cold, arriving, and ready states in setup and onboarding. It owns its
StyleX sizes, tones, `surface="avatar"` onboarding variant, and progress orbit;
the indeterminate arc animates an HTML wrapper around the SVG to remain
compositable on Retina displays. The migration keeps the previous rendered
geometry and palette; its verification and the one product-theme colour bridge
are recorded in the
[StyleX migration note](../../../../.agents/notes/implemented/simplification/2026-09-26-agent-readiness-stylex.md).

## Shared cues

The [conversation drop overlay](shared/conversation-drop-overlay.tsx) paints a
non-interactive mask over the active drop zone; the parent owns hit testing and
drag state.
The [MCP transport icon](shared/mcp-transport.tsx) supplies the transport glyph to
settings controls. Their visual rules are component-local StyleX, with the
overlay's light/dark alpha tied to the app's explicit theme. See the
[migration decision](../../../../.agents/notes/implemented/simplification/2026-09-26-shared-cues-stylex.md)
for the visual-equivalence boundary.

## Session controls

The [workdir mode selector](shared/workdir-mode-selector.tsx) offers local and
worktree modes in a compact menu. The companion worktree checkbox pill uses its
flat `surface="context"` presentation in the chat landing composer. An
unavailable worktree remains visible with
its reason; after session creation the current mode is an inert, tooltip-named
value rather than a disabled action. The
[session relation card](shared/session-relation-card.tsx) presents opened/opened-by
provenance in the conversation and operation stream, with navigation enabled
only while its exact target is available. Both components own their visual
rules in StyleX; the [session-control decision](../../../../.agents/notes/implemented/simplification/2026-09-26-session-controls-stylex.md)
records the preservation boundary.

## Conversation access

`session-sharing.tsx` holds the desktop header's access surface: the team
visibility copy (`getSessionSharingLabel` / `getSessionSharingDescription`), the
list-row `SessionSharingIndicator`, the `SessionArchivedBadge`, the team-share
confirmation dialogs, and `SessionAccessControl` — the one header control
showing Private / Team read-only / Team can edit. Machine owners manage independent
read grants through the platform `sessionAccess` port in both workspace modes;
public publication remains a separate section. Read-only targets mount the
independent history reader. See the draft [session access Spec](../../../../specs/session-access.md).

Team visibility is resolved by `hooks/use-session-sharing.ts` over
`lib/session-sharing.ts`. Static publication lives in `sharing/`, with
`hooks/use-session-share-management.ts` owning the editor and its read-only
companion `useSessionShareStatus` answering the header's "already shared?".
`sessions/session-chat-interface.tsx` owns the editor instance both the control
and the "…" menu open. Rationale:
[header share control](../../../../.agents/notes/implemented/feature/2026-09-14-session-header-share-control.md).

## Terminal

`terminal/terminal-theme.ts` resolves CSS colors synchronously through a disposable
probe with transitions disabled, so the global reduced-motion rule cannot blank a
terminal. [Decision](../../../../.agents/notes/implemented/bug-fix/2026-09-09-terminal-reduced-motion-colors.md).

In the bottom terminal panel, hold Cmd on macOS or Ctrl on Windows/Linux and
left-click an HTTP(S) URL to open it. A text selection prevents the click from
opening a URL. Plain-text links show a pointer and underline while the modifier
is held. OSC 8 links keep the default xterm decoration and use the same click rule.
Plain-text detection accepts ASCII URLs and joins wrapped rows.
