# Session detail shell: side panel, side chats, opened sessions, browser mount

The outer session shell, its right-hand side panel, side chats, session-to-session relationships, and preview/browser mounting.

Scope: `packages/components/src/components/sessions`. Binding rules and the
pointer to this page live in
[that directory's AGENTS.md](../../packages/components/src/components/sessions/AGENTS.md);
this page is the full text of the rules summarised there.

The hosted PR detail panel displays GitHub's explicit stack membership and ordered
layers when available. Layer links open GitHub. A failed stack detail read leaves
membership visible; stack merge is delegated to GitHub rather than the legacy
synchronous merge endpoint. Local PR summary access still opens GitHub externally.
[Decision](../notes/implemented/feature/2026-11-02-github-pr-stack-view.md).

- `session-detail.tsx` — outer shell/tabs (desktop: `desktop-session-detail-layout.tsx`;
  mobile drill pages use `../mobile/mobile-drill-page-layout.tsx`). The desktop split's resize
  handle paints nothing at rest: hover shows one centred ink block, keyboard focus a darker and
  taller one, drag the darkest, and the block is a `ResizableHandle` child so it never shifts
  panel geometry ([decision](../notes/implemented/feature/2026-10-31-session-sidebar-resize-handle.md)).
  All Changes UI lives here via
  `session-changes-sidebar.tsx` (story: `SessionChangesSidebar.stories.tsx`). Desktop file/diff
  viewers never split the conversation surface: opt-in Files, All Changes, Browser, conditional PR,
  Sub-conversations when available, and file/attachment/conversation-diff/turn-diff tabs all live in the right panel under
  `session-side-panel-tab-bar.tsx`, and every tab is closeable. Panel kinds are declared in one
  registry (`side-panel/registry.ts`) that owns cardinality (`singleton` for `files`, `changes`,
  `pr`, `sub-conversations`; `keyed` for `file`, `diff`, `attachment`, `session`; `multi` for `browser`,
  `ios-simulator`, `android-emulator`), split eligibility, detachability, and detached window sizing.
  Singleton and keyed panels focus their existing tab (or detached floating window) when reopened;
  multi-instance panels stay available in the `+` launcher so users can open multiple browsers or
  simulators in parallel (backed by multi-origin `LocalPreviewProxyManager`, multi-device
  `DevicePreviewService`, and per-instance `PublicBrowserService` views). Functional panels start
  from an empty state, are added through its launcher or `+` menu, and persist their open instances,
  unified custom `tabOrder`, split pair, and active selection per parent session in frontend local
  storage. Any tab can be dragged horizontally across the strip to reorder freely across kinds;
  `sidePanelTabs` is the SINGLE statement of strip order (ordered by `sidePanelTabOrder`) and every
  close handler takes its fallback neighbour from the derived `sidePanelTabIds`.
  Tabs retain the readable 72px minimum and the strip scrolls rather than compressing all tabs.
  If the actual tab-strip viewport is narrower than one tab, the tab is capped to fit it;
  labels yield space before close buttons, which remain visible on selected and unselected tabs.
  Truncated labels keep their full accessible name and hover title. A very narrow viewport omits
  the edge fade so it cannot obscure a close target; selecting a tab brings it into view.
  Any two splittable device previews (including two iOS Simulator instances, or iOS + Android) can
  be dragged onto each other's center zone to form a split: the tab bar draws the pair as one
  tray-and-key group, and selecting either member shows both side by side (`getFixedPanelPlacement`).
  A `SidePanelSplitHandle` between them resizes the halves within 25–75% (arrows step, double-click
  resets, a swap keeps each screen's width); the ratio is session-local, not persisted. Dragging a
  member clear of its group, detaching it, or closing either member dissolves the split; it persists
  with the open instances as `sidePanel.split` and is dropped on restore unless both members are
  still open. The unified drop rules live in `resolveSidePanelDropIntent`.
  Sub-conversations stays docked. It lists visible, active descendants of the current root
  via `collectSessionTreeTargets`, folding contained Tabs and Side Chats into their owner.
  Live work (including permission waits) takes precedence over a still-effective settle,
  then unread output, then idle. Archiving the last row leaves the open panel closeable.
  Long-pressing or dragging a detachable tab clear of the tab strip / outside the main window (or using its
  context menu) detaches it into an independent floating window (`DetachedPanelWindowPortal`, backed
  by Electron companion windows in `apps/electron/src/main/detached-panel-windows.ts` and live
  `WebContentsView` reparenting in `public-browser-service.ts`). Workspace-persistent panels
  (`detachedPersistence: 'workspace'` in `SIDE_PANEL_REGISTRY`: `file`, `diff`, `attachment`, `pr`,
  `files`, `changes`, `browser`, `ios-simulator`, `android-emulator`) are owned by
  `workspaceDetachedPanelsStore` (`side-panel/detached-panels.ts`, sharing popup lifecycle with
  session-scoped Side Chats via `detached-popup-transport.ts`) and rendered at workspace scope by
  `WorkspaceDetachedPanelHost` alongside `<Outlet />` under `/$workspaceName/_auth`, so navigating
  to Daily Notes, another session, or New Chat within the same workspace keeps those floating windows
  open and preserves scroll position (and epoch-gated `file-viewer-view-state-cache.ts` restores
  scroll position and write-through unsaved drafts across Detach / Dock Back / off-session dirty
  close without allowing unmount cleanups to resurrect discarded state). All closes funnel through
  `closeRecord`/`closeMany` with an explicit `DetachedCloseReason`: switching workspaces, signing
  out, losing root or distinct subject session / feature / device access, or host teardown closes
  windows programmatically with fresh-snapshot `flushSync`, destroys detached `PublicBrowserService`
  native views using `subjectSessionId`, evicts structured `device-preview-cache` scopes, and clears
  view-state caches; Dock Back preserves browser views and device caches for reparenting while
  explicit OS close while off-session destroys them and updates `lody:last-active-tab:<sessionId>`
  via `lib/session-draft-tabs.ts` so clean tabs do not reappear on return. `SessionDetail` connects
  through `useSessionDetachedPanels`, drains queued `pendingRedocks` in FIFO order, excludes
  detached `toPublicBrowserId` entries across both current and background `cachedBrowserSessions`,
  and keeps session-scoped panels (`SessionScopedDetachedKind`: Side Chat `session`) session-local.
  `PopupWindowShell` (via
  `attachPopupDocumentMirror`) mirrors stylesheets in cascade order across both `head` and `body`
  (production `vite-boot-shell.ts` relocates entry `<link rel="stylesheet">` tags into `<body>`),
  propagates dynamic `<style>.textContent` mutations, mirrors `adoptedStyleSheets` and non-boot
  root `data-*` theme attributes, installs local `focus-modality`, `scrollbar-presence`, and
  `ResizeObserver` loop-error suppression, cleans up mirrored nodes/sheets on dispose, and waits
  for stylesheets to load before revealing Electron detached windows. `@pierre/diffs` is patched
  (`patches/@pierre__diffs@1.6.1.patch`) so `<diffs-container>` auto-registers in foreign popup
  windows and internal DOM checks / pointer listeners stay cross-realm safe; preserve those hunks
  when upgrading `@pierre/diffs`. Detached windows support Pin (always on top), informative deduplicated OS/Dock
  titles (`formatDetachedPanelWindowTitle`), in-window drill-down (`detachedDrillStacks` with Back
  navigation when opening files or diffs from detached Files, All Changes, or Side Chat windows),
  and Dock Back to the sidebar. Dock Back and detached window close promote any dirty drilled file
  into `viewerTabs` before clearing the drill stack, and closing a detached window re-docks durable
  Side Chats and dirty file editors instead of discarding them. Keep `desktopPanelShell` free of
  trapping stacking contexts (`isolation: 'isolate'` at `z-index: auto`) so the `z-index: 20` tab
  bar stays above Electron's `z-index: 10` `WindowDragStrip`.
  Each `PopupWindowShell` binds clipboard operations to its own window. This keeps asynchronous
  copies tied to the initiating document when multiple panels are open. The file tree and viewer
  menu supply the local writer when running actions built in `SessionDetail`. Markdown tables and
  spreadsheet selections also construct their HTML and plain-text clipboard items in that window.
  Opening a viewer dedupes by viewer id and expands that panel. Every desktop viewer activation
  path goes through `selectSidePanelTab`, so fixed panels, side chats, and viewers remain mutually
  exclusive even when content opens the viewer without a tab-strip click.
  `Side Chat` is the dynamic conversation-panel exception: each launch forks the mounted left-side
  conversation's latest forkable Assistant turn and may create another right-panel tab. Its durable
  child Session carries `childSessionPlacement: 'side-panel'`, so it stays out of the top child-tab
  strip and gets no sidebar row of its own, while otherwise using normal Session
  history/config/runtime behavior. It DOES still roll up into its parent's sidebar row
  (`buildChildSessionsByParent` in `session-list-rows.ts` groups by bare `parentSessionId`) — side
  chat activity and unread state are meant to surface on the parent conversation, so do not add a
  placement filter there.
  Do NOT confuse that with `SessionMeta.openedBySessionId` (immutable creation provenance) or
  `SessionMeta.parentConversationId` (`SessionId | null | undefined`, mutable logical parent).
  The opened or attached Session stays INDEPENDENT — own workspace, machine, project, lifecycle,
  sidebar row — and is only INDENTED under its logical parent by `lib/session-opened-by-tree.ts`.
  It must never be turned into a `parentSessionId`, never roll its own active-session activity
  into an expanded opener's row (only manually collapsed opener rows aggregate hidden child
  status into their trailing mark), and never be filtered out of the session list. The durable
  operation rules live in the [Session relation contract](../../specs/session-relations.md).
  While both endpoints exist, both directions of that link are navigable: the sidebar tree plus
  its "Go to Opener Session" row menu,
  `SessionHeaderMenu`'s `openedByRelations` ("Opened by …" / "Opened sessions"), and
  in-conversation relationship cards. A successful `session_create` Operation completion links to
  each exact `target.sessionId`; the opened Session's first scroll row links back to its exact
  `openedBySessionId` and shows the opener's live title. The latter is passed through
  `SessionChatStream.leadingContent`, never persisted as fake history. These are wired from
  `session-chat-interface.tsx` via `openedSessionsAtomFamily` — that atom excludes
  `parentSessionId` rows on purpose, so a Session is never presented in both relationships.
  An agent running inside a CHILD TAB can create one of these, so the opener is often a Tab with
  no sidebar row. `openedBySessionId` always keeps that PRECISE Tab, while new creates also persist
  `openedByRootSessionId` when a root route is required. Navigation must carry both dimensions
  (`SessionNavigationTarget`: root `sessionId` + exact `tabSessionId`) and encode the latter through
  `session-tab-url.ts`; opening only one id either loses the Tab or routes to a hidden child. For
  pre-existing data, `resolveOpenedByNavigationTarget` derives the root from the opener's
  `parentSessionId`. Sidebar indentation uses the same persisted root first, then the legacy
  `buildSidebarOpenerRowResolver` fallback (`SessionListRow.openedByRowSessionId`). Do not collapse
  the two ids into one field, and do not give the child Tab a sidebar row to nest under. Permanent
  deletion keeps surviving Sessions' `openedBy*` fields as historical provenance. After metadata
  hydration proves that the exact opener or its route root is gone, show that provenance without a
  navigation action; an id alone is not evidence that a route exists.
  Unlike a fixed panel, a side chat is a tab the moment it exists, so mounting every one of them
  would open a Loro session doc per side chat even for a user who never expands the panel: mount one
  when it is first selected (`mountedSideSessionIds`), plus any fork target still waiting to report
  durable history, and keep it mounted after that.
  `useSessionForkCapabilities` resolves the bound Provider's runtime overrides for Tab,
  Side Chat and worktree fork availability, so Pi extension selections use their matching cache.
  Show the launcher only when the active conversation's provider has authoritative native-fork
  support; keep it visible but disabled when that conversation's machine is explicitly offline. That
  offline rule lives ONLY in `getSideChatLauncherState` — the shared fork entry point stays
  offline-clickable.
  Right-panel selection, collapse, route changes, and component cleanup must never delete it. Explicit
  tab close (× or the native close action) closes immediately via `closeSideChatSession`
  (optimistically removing the tab, persisting `isTabClosed: true`, and hiding it from the side panel
  across devices while keeping its content and surfacing it in the Closed conversations list to reopen
  into the right panel), then requests ACP termination without holding the UI if the Side Chat is still
  closed. If persisting `isTabClosed` fails, roll back the tab and report the error; if only termination
  fails or times out, keep the Side Chat closed and show a non-modal warning that its agent may still be
  running. An unused Side Chat keeps a safe stop-before-delete order (falling back to `isTabClosed: true`
  if stop fails, and deleting only if never used and the caller may permanently delete it). In an
  archived workspace, `archivedSideSessionsAtomFamily` keeps open Side Chats visible in the right panel
  and closed Side Chats reachable in the Closed conversations list, review-only. Parent-session
  permanent deletion instead discovers direct `parentSessionId` children and requires the complete metadata
  cache before it selects that destructive set.
  Native fork handoff keeps the source conversation active after RPC acknowledgement while the
  new child tab mounts and syncs in the background; activate it only after its real chat surface
  reports durable history ready, so the user never sees the target's transient empty state.
  The header/mobile "More" menu forks the latest completed rendered assistant turn through the
  mounted active chat surface's ref; the split desktop toolbar must not mount or subscribe to a
  second session doc merely to discover that turn. Keep its capability, archive, pending/loading,
  and RPC path identical to the assistant-footer fork action.
  When the authoritative capability cache advertises worktree forking for a Git-backed project,
  those entry points first offer shared-workspace Tab or new-worktree Session. A worktree fork keeps
  the source route active after the accepted response, persists its target id locally so refresh can
  reattach, and navigates only after the target publishes committed root-Session meta. Dirty-source
  confirmation means committed `HEAD` only; never imply that uncommitted or untracked files move.
  Browser side-panel state and the mobile deep link are named `browser` / `?browser=1`; the removed
  `preview` values are not migrated. The iOS Simulator is a separate fixed panel beside it
  (`ios-simulator` / `?simulator=1`), offered only when the main conversation's target machine is a Mac;
  child tabs and Side Chats share that main conversation binding. It shares no state with Browser, stays mounted once opened like Browser, polls only while a
  preview is preparing and on screen, and tells its still-mounted viewer when it is hidden. Its rules live in
  [ios-simulator/AGENTS.md](../../packages/components/src/components/sessions/ios-simulator/AGENTS.md). Once opened, keep `SessionBrowserPanel` mounted while other fixed side-panel
  tabs are active so managed DOM state and Electron native-view history survive tab switches.
  The desktop layout also keeps the whole side panel mounted while COLLAPSED (it only hides it), so
  anything in there that polls or holds a connection must take an explicit on-screen prop and pause
  itself — `SessionBrowserPanel active` and `PrTabContainer visible` (which reaches
  `useGitHubPrDetails`, where it gates the same pause path as a hidden tab). Adding a poller to that
  subtree without such a prop silently keeps it running for collapsed sidebars.
  Panel mount is not preview ownership: never release a local endpoint or revoke a remote tunnel
  from component cleanup. The CLI owns local endpoints per `(sessionId, targetOrigin)` (LRU cap 8
  per session, serialized per origin with session/global close generations) and device previews per
  `(ownerSessionId, deviceKey)` (releasing local proxy endpoints by `(sessionId, endpointId)`),
  while active remote connections live in the session doc until revoke/expiry. The renderer
  retains logical Browser address/history for up to 80 `browserKey` entries and keeps at most five
  Managed Preview iframes alive (`managed-preview-frame-cache.ts`: one LRU frame per `browserKey`,
  destroyed after 10min parked) so route/session switches preserve the page's browsing context.
  Shared `state-preserving-iframe-host.ts` drives `moveBefore` parking for both Managed Preview and
  device previews — a detach/attach pair rebuilds the browsing context, so on other engines parking
  and re-hosting costs two reloads and the module deliberately falls back to a fresh iframe per mount.
  Foreign-document hosts (`host.ownerDocument !== document`, i.e. detached floating windows) bypass
  the main-document parking lot (because `moveBefore` cannot cross `Document` boundaries), evict any
  parked main-document frame for that key, and mount an owned iframe directly in the detached window.
  A parked frame keeps its viewer URL and capability token live in this renderer, so it must die
  once that capability is no longer the session's current one; derive that from panel state (an open
  address with no managed `viewerUrl`) plus explicit revoke, and do not scatter new imperative
  `clearManagedPreviewFrame` calls at each release site. On a cache miss, reacquire the idempotent
  local endpoint or reuse a still-usable session connection without creating a new tunnel.
  `SessionBrowserPanel` keys its internal controller by `browserKey = toBrowserInstanceKey(session.id, instanceId)`
  (`publicBrowserId = toPublicBrowserId(session.id, instanceId)`) so state, effects, and
  `useSessionDoc` stay isolated per instance and never survive an in-place session switch.
  Electron public-browser restoration only reattaches the existing `WebContentsView`; it must not
  issue another navigation to the cached URL, which would silently reload and lose page state.
  In Electron main, `companion-windows.ts` unifies Today and detached panel companion windows with
  per-owner loss fanout, lazy fresh theme options, navigation/redirect/nested-popup lockdown, a
  unified `app.companionFullscreen` push channel, quit-unload exclusion for owned companions, and
  reload suppression. `PublicBrowserService` tracks one service across windows with explicit
  `ownerWindow` vs `hostWindow`, rejects unknown `targetWindowName`s instead of falling back to
  `ownerWindow`, re-homes views on companion `close` before native teardown, and preserves existing
  healthy views if transient bounds normalization fails.
