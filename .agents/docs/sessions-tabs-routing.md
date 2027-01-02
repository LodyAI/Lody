# Session tabs, desktop top bar, and ?tab routing

How the desktop session chrome is assembled and how the active conversation tab is derived from the URL.

Scope: `packages/components/src/components/sessions`. Binding rules and the
pointer to this page live in
[that directory's AGENTS.md](../../packages/components/src/components/sessions/AGENTS.md);
this page is the full text of the rules summarised there.

- Desktop top bar is ONE merged row (no repo-title header row): `SessionTabBar`
  with `leftSlot` (sidebar expand + macOS traffic-light inset via `className`)
  and `rightSlot` receives a portal from the existing root chat controller
  (IDE launcher / Browser / "…" menu / sidebar toggle — no title, no PR badge).
  All macOS traffic-light insets (sidebar header, this bar's `topBarMacInset`,
  `reserveMacTrafficLightInset`, the landing expand button, and the
  root drag strip) are gated on `!useElectronFullscreen()` — the main process
  pushes `app.fullscreen` and the lights auto-hide in native fullscreen.
  With the 66px rail visible, three 14pt native buttons have 4pt gaps and
  8pt side insets. The buttons start 10pt below the window top and centre at y=17.
  The first navigation action starts at y=40. The secondary list, conversation
  and panel controls centre at y=22 in a 34px row below the 5px frame inset.
  Bot and Session use `useDesktopConversationHeaderStyle` for this borderless row.
  The shared frame hosts Back and Forward above the sliding list. The list toggle
  stays visible beside them on Bot and Sessions, alongside the creation menu.
  The toolbar host follows the panes in DOM order so Electron processes the
  buttons’ no-drag regions after the window drag strips. Full-page destinations
  keep the arrows and use the same 34px row with a 4px gap below it.
  `SidebarHistoryControls` reserves space in the leading page or pinned Today
  when the shared frame already owns navigation.
  Without the rail, the first light starts at (16, 16) and centres at (23, 23),
  aligned with the sidebar icons (see the [baseline correction](../notes/implemented/bug-fix/2026-09-30-macos-traffic-light-baseline.md)).
    On Windows the native title bar is
    hidden (`titleBarStyle: 'hidden'` + transparent `titleBarOverlay` with
    theme-tinted glyphs, see `apps/electron/src/main/window-theme.ts`). The
    transparent background lets renderer Modal/Dialog backdrops dim the area
    beneath the native controls. The OS draws the caption buttons
    in a 36px strip (centerline y=18) OVER the window-top rows. Rows reaching
    the right edge pad by the measured strip width (`useWindowsCaptionPadStyle`,
    `--window-caption-inset-right`), and `useWindowsCaptionRowPadStyle` (8px of bottom
    padding, or 7px with a bottom border) lifts every h-11 row's controls from y=22 onto the caption
    centerline — the Windows analog of the traffic-light row pad.
    Mobile never renders `SessionTabBar`; it uses `MobileSessionTabSheet` instead.
    Desktop session tabs (not drafts or file/diff viewers) are mention drag
    sources: the parent tab uses HTML5 drag, child session tabs arm the
    in-flight store from the strip's dnd-kit pointer drag. Dropping onto the
    conversation inserts a mention of that tab; dropping onto another tab
    still reorders. Pointer-over-conversation wins over closest-tab collision.
    A lone parent Session tab is not draggable; enable tab drag only once a
    second visible tab exists. On desktop, Cmd/Ctrl+W is the native Close
    accelerator. The default-off Developer Mode beta can select its close scope
    from persistent explicit interactions, with hover dwell only before explicit
    ownership. Weak selection cannot close the window while another close scope
    is visible; the [semantic targeting Spec](../../specs/semantic-action-targeting.md)
    owns the experiment and empty-panel behavior. Session-detail registers a tab closer: focused side panel or
    conversation tab closes, including the parent when siblings remain. With only
    one conversation tab, the conversation region yields to window close without
    changing shared tab state. Middle-clicking a tab with a close button runs its ×
    action without selecting it first. Tab close writes shared `isTabClosed`,
    selects the next open neighbour (right then left), or enters a local draft.
    `?tab=empty` remains an entry sentinel: after hydration, reuse a local draft or
    create one and replace the URL. Mobile viewers remain active. With
    no closer mounted (Chat Landing and other surfaces) the chord closes the
    window.
    Each Session tab has ONE leading status slot, priority-ordered
    `waiting > working > unread > agent icon`, matching the sidebar row
    (`sidebar-row-shared.tsx`) and the mobile tab sheet. Test `isWaiting` BEFORE
    `isWorking`: a permission request is also live presence, so the busy spinner
    otherwise swallows the one state that needs the user. Waiting renders the
    sidebar's `Hand`, never an amber dot — `--primary` and `--status-warning` are
    both amber in the shipped themes, so an amber waiting dot beside a primary
    unread dot reads as the same marker. Unread comes from
    `sessionHasUnreadMessages` (`lib/session-read-receipt.ts`, the same
    timestamp comparison as read receipts, excluding closed/archived conversations; only the
    closed-list trigger and its rows surface theirs, via `closedSessionHasUnreadMessages`) and is
    suppressed on the ACTIVE tab, which is the surface clearing it. A child tab
    is the only place its own unread state can surface — sub-sessions get no
    sidebar row — so do not drop the marker from any tab renderer.
    Desktop tabs share width equally whenever all can reach `ACTIVE_TAB_MIN_WIDTH`;
    below that threshold the active tab keeps that width and the others share the remainder,
    provided the strip viewport is at least 366px wide. Narrower strips divide evenly.
    Browser flex owns resting widths, including initial/restored tabs: these do not
    run an opening width animation. Item margins alone own the 6px inter-tab gap.
    A pointer-triggered close freezes every surviving tab at its current width
    (Chromium's `in_tab_close_` rapid-close mode) so the next tab's close
    button lands under the cursor; the freeze only arms on a pointerdown inside
    the strip, so keyboard/programmatic closes relayout normally. The freeze
    decision runs DURING RENDER (React's derived-state adjustment), so a
    removal commit's first painted frame already carries the frozen widths —
    deciding it in an effect let the unfrozen allocation commit first and
    flashed survivors at the fresh width for a frame. The freeze
    releases when the pointer leaves an EXPANDED region — 40px below the strip
    and 60px toward the new-tab button, like Chromium's MouseWatcher — or on a
    tab add, a viewport shrink below the captured width (a wider viewport keeps
    it), or a single remaining tab. Widths freeze by role, not by tab: a
    survivor that becomes active mid-freeze takes the captured active width
    while the deselected tab drops back to the inactive width. Closing only the
    LAST tab never enters the mode — the new last tab already ends at the right
    edge — and closing the last tab while frozen re-spreads the survivors over
    the occupied width instead of shrinking the budget, keeping that edge
    under the cursor. Frozen removals slide closed (the survivor starts with the
    freed width as an inline-start margin) over a 200ms transition that reduced-motion
    users skip. Adding or restoring tabs and releasing the freeze return directly
    to flex. See the [browser-width decision](../notes/implemented/architecture/2026-09-21-browser-owned-tab-widths.md)
    for DOM capture and ResizeObserver update ordering.
    **One canvas, and the ACTIVE tab is the brightest, lightly raised surface in the row.**
    `--background` runs unbroken from this bar down through the message list and
    out to the frame; tabs sit ON that canvas and must not break it (do not give
    the bar row its own strip color). Shared `tabPillStyles` (`../shared/tab-pill-strip.tsx`,
    shared with `session-side-panel-tab-bar.tsx`) uses `@lody/ui`'s tray-key
    material so the active tab is always brighter and lightly lifted above
    recessed inactive tabs in both light and dark modes: `colors.trayRaised` +
    `sheen.raised` + `shadow.raised` for the active pill (pure white over the
    light canvas; `hsl(0 0% 21%)` with top catchlight over the dark canvas), and
    flat borderless `colors.trayBackground` + dimmed text for inactive tabs
    (stepping up to a 9% foreground tint on hover). `AdaptiveTabStripItem` keeps
    `paddingBlock: '2px'` and sets `overflow: 'visible'` + `zIndex: 1` on the
    resting active item so `shadow.raised` is never clipped while inactive and
    entering items stay clipped. A `solo` tab spans the row and therefore drops
    the fill; a full-width pill would paint the whole bar.
    Tab selection and solo transitions are instantaneous: `tabPillStyles.{active,inactive,solo}`
    pins `transitionProperty: 'none'` and tab surface styles (`SessionTabBar`,
    `SessionSidePanelTabBar`, `TabPillStrip`, and split-group pills) must never
    declare CSS transitions on `background-color`, `box-shadow`, or `color`
    (closing a second tab or switching from a multi-tab session to a solo session
    otherwise stretches the raised pill across the full bar while it fades out).
    Both `AdaptiveTabStrip` and `SessionSidePanelTabBar` require a `scopeKey`
    prop that internally remounts their stateful strip (`key={scopeKey}`), while
    keeping outer toolbar slots (`leftSlot`, `rightSlot`, `moreSlot`, `endSlot`)
    stable: `SessionTabBar` passes `scopeKey={parentSession.id}`, keys the parent
    `AdaptiveTabStripItem` by `parentSession.id`, and scopes inline rename state
    to `parentSession.id`; `session-detail.tsx` passes `scopeKey={activeSession.id}`
    to `SessionSidePanelTabBar` so Framer Motion's `LayoutGroup` never springs
    tabs across sessions. `scripts/check-session-tab-transitions.mjs` enforces
    these transition and scope-key boundaries in `pnpm check:quick`.
    **Keep the surface ladder ordered — canvas → inactive → active — and MEASURE
    it (`getComputedStyle`), don't eyeball the token names.** Do NOT reach for
    `--tab-active` / `--tab-inactive`: `--tab-active` is `--background`, so the
    active tab would vanish into the canvas. Text hierarchy DOES resolve in both
    themes — keep `themeColors.tab*Foreground`.
    Repo identity lives in the desktop-only `session-info-bar.tsx` glued above
    the composer (the "canonical cluster + fixed stage" bar detailed below; it
    replaced the header `PullRequestBadge` and the old `session-context-strip.tsx`)
    and in the "…" menu (Repository/Machine/branch info rows). `changesDiffStat`
    uses the completed live Changes list's totals when available, with the active
    sidebar session's `SessionMeta.diffStats.allChange` as its initial snapshot.
    The Changes surface owns the live query and the bar consumes its result.
    In a multi-member workspace, `SessionAccessControl` sits in the desktop toolbar
    before the "…" menu only while effective access is `Private`; Team and unresolved
    states stay hidden. Single-member workspaces do not resolve or pass sharing state.
    Its popover's team action enters the existing parent-owned confirmation flow. Keep the full
    status/action in `SessionHeaderMenu` as the mobile/compact fallback.
    The "…" menu's `Change owner` submenu writes `SessionMeta.userId` — the OWNER
    field, which drives the sidebar My/Team split, the row author avatar, CLI
    Code Collab owner checks, and usage attribution. It is not sharing/visibility
    (that is machine + local-project grants, `use-session-sharing.ts`) and the two
    must stay separate actions. Gated on `useWorkspaceMembers().isMultiMember`:
    a solo workspace has nobody to hand the session to, so no owner UI renders.
    Any member may transfer, mirroring task owner assignment.
- Rename from the mobile menu, desktop toolbar and command uses
  `handleRenameCurrentSession` and its shared `canRenameCurrentSession` check.
  Metadata must match `activeTabSessionId` and be unarchived; mobile replacement
  viewers suppress Rename while desktop side viewers do not. The ID match also
  rejects a draft or pending child's display fallback to the parent. Opening the
  existing dialog snapshots its target; saving does not re-read the active tab.
- **The `?tab` search value is the single source of truth for the active
  conversation tab.** `session-detail.tsx` DERIVES the active tab from the
  route search (`resolveActiveSessionTab` in `lib/session-tab-url.ts`; drafts
  encode as their full `draft:<id>` id, children as `session:<id>`) and tab
  activation NAVIGATES instead of setting state — user-driven switches PUSH so
  tabs participate in history back; structural rewrites (draft promotion,
  closing a dead tab) replace. Never reintroduce a mirrored
  `activeTabSessionId` state or URL↔state sync effects: two stores reconciled
  by passive effects is exactly the render-loop freeze of #193. The derivation
  is TOTAL and takes the URL at its word: a `session:` tab the meta replica
  has not delivered yet stays ACTIVE behind a pending surface, because
  treating a transient replica gap as "this tab does not exist" is what
  bounced a just-promoted draft back to the parent (#199 regression). Only
  positive evidence resolves away from the named tab (a closed conversation, which
  includes an archived child of a live workspace but not the open tabs of an archived
  workspace; a side-panel child; or a device-local draft that is provably gone). A confirmed
  shared close replaces only the still-current URL choice with an open neighbour
  or `empty` (materialized into a local draft); this narrow invalidation never reopens the parent or mirrors selection
  into React state.
  In-conversation created-Session cards can carry only the child Session id. When that id is
  already a known tab in the mounted workspace, navigation stays local; a closed target goes
  through the closed-list action (Reopen; Restore for an archived child of a live
  workspace) and waits for its open metadata projection before
  selection instead of routing through the child root URL or letting stale close metadata
  redirect the explicit request to an open sibling.
  The pending request is keyed by its source Session as well as its URL tab value, so
  switching between two tabless Session routes cancels the old request.
  Promotion keeps its `pendingDraftChildSessionIds` entry
  as a draft→child resolution alias through the send window. The ABSENT value
  means "no explicit choice" and is reserved for external entries: the session
  ROUTE's `beforeLoad` fills it from the last-active store as one replace
  redirect (the route has its own navigation's params, so no workspace-slug
  staleness to dance around), which is why in-session activation encodes the
  parent EXPLICITLY as `session:<parentId>` (`formatExplicitSessionTabSearch`)
  — an absent parent write would be re-restored. Cross-surface "go to session"
  links keep `formatSessionTabSearch` (parent → absent → restore). Every
  `session-detail.tsx` URL writer goes through `writeSessionUrlTab`, which
  drops a write whose captured session no longer matches the current route —
  an async caller resolving after a switch must not yank the router back.
