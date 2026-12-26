# components/sessions

`CLAUDE.md` symlinks here. Edit `AGENTS.md` only.

Read parent rules and linked context.

## [Tabs and `?tab` routing](../../../../../.agents/docs/sessions-tabs-routing.md)

- ONE `SessionTabBar` row; traffic-light insets gated on `!useElectronFullscreen()`.
  Hide IDE/share pills below `SESSION_PAGE_HEADER_PILLS_MIN_WIDTH_PX`; keep them on `⋯`.
- Conversation and side-panel tabs share `TAB_PILL_*_CLASS`. Never
  `--tab-active`/`--tab-inactive` (both collapse onto `--background` in dark).
- One leading status slot per tab, `waiting > working > unseen failed > unread > agent icon`;
  Test `isWaiting` first; use `sessionHasUnreadMessages` and `hasUnseenFailedLatestTurn` to exclude closed/archived output.
- `?tab` owns selection; never mirror it in state (#193). Confirmed shared closure
  may replace the current choice with a neighbour or local draft. Close writes
  `isTabClosed`, never archive/delete; reopen clears only it, never unarchives.
- Cmd/Ctrl+W ownership: [command rules](../../lib/commands/AGENTS.md).
- `Change owner` writes the OWNER `SessionMeta.userId`, never sharing;
  candidates need machine/project access.

## Opener provenance

- Keep `openedBySessionId` / `openerRootSessionId` (immutable creation provenance)
  distinct from `parentConversationId` / `openedByRowSessionId` (mutable logical parent
  row, where `null` detaches without falling back). `resolveSidebarLogicalParentRowId`
  and `resolveSidebarOpenerProvenanceRootId` live in `lib/session-opened-by-tree.ts`;
  `buildSidebarOpenerRowResolver` walks `parentSessionId` to root using sidebar
  `allActiveSessions`, never visible rows. Preserve the precise opener and independent
  child workspace; `parentSessionId` children stay out of `sessionListAtom` rows.

## [Shell, side panel, side chats](../../../../../.agents/docs/sessions-side-panel.md)

- Desktop file/diff/browser/PR viewers are closeable right-panel tabs; never split
  the conversation. `sidePanelTabs` owns order and close fallback neighbours.
  Registry, stacking-context (`desktopPanelShell`), and detached-window invariants live in
  [side-panel/AGENTS.md](side-panel/AGENTS.md).
- Side Chat is a durable child Session (`childSessionPlacement: 'side-panel'`):
  no top tab or sidebar row; rolls up into parent. Close sets `isTabClosed`, stops agent;
  mount lazily.
- `SessionMeta.openedBySessionId` is presentation-only provenance: never
  `parentSessionId`, never rolled into the opener, never filtered out of the
  list. Navigation carries root + exact tab ids.
- The collapsed side panel stays mounted: polling/connections need an on-screen
  prop and must pause while hidden.
- Panel mount is not preview ownership — never release an endpoint or revoke a
  tunnel from component cleanup.

## [Browser and Managed Preview](../../../../../.agents/docs/sessions-browser.md)

- Managed Preview accepts only agent LOOPBACK; everything else uses public-browser capability without iframe/system-browser/CLI/gateway fallback.
- Approval never authorizes LAN previews; `fromPage` refuses private LAN (address bar only).
- Preload one bounded frame after live confirmation; require atomic moves, no polling, and safe cleanup after takeover.
- Static HTML uses `srcdoc` (`useManagedPreviewFrame`) or consented `local-html-preview.tsx`; never render partial text, and destroy static frames with their tab.
- `PublicBrowserSurface` uses `observeBlockingOverlay(..., { includeMenus: true })` so native `WebContentsView` never covers popovers or menus; external links use `openExternalUrl`.
- Encrypted remote preview controls require the protected feature host and verified write role, never ordinary proofs, and disclose plaintext tunnel transit.
- Preview comment writes go through `runtime.writer.mutatePreviewVisualComments`, never the store's `setState`.

## [Conversation surface](../../../../../.agents/docs/sessions-surface.md)

- Mobile chat composers/questions own keyboard lift; other side panels use
  `nativeKeyboardInset`. Wide sessions inherit root padding once.
- Message-list crash fallback preserves the composer and copies the shared report
  with the original error and React component stacks.
- Read receipts require per-surface `isVisible`, foreground and interaction; not mounting alone.
- Every user management action uses `useSessionActions`; its shared guard checks current Repo metadata for every affected target before side effects, including contained/opened sessions.
- `RenameSessionDialog` and `ParentConversationPickerHost` mount zero hooks or active-list
  subscriptions when closed (`target == null`). `RenameSessionDialog` keeps AI title
  regeneration draft-only until explicit Save, shares availability via `resolveSessionAiTitleAction`
  (treating unknown presence as non-offline), and fences/cancels in-flight generation on edit, dismiss, or target switch.
  `ParentConversationPickerDialog` computes cycles over `allActiveSessionsAtom`, filters
  displayed candidates through `useVisibleSessionMetas` (never leaking private or read-only
  sessions), captures `useModalContainer()` for mobile Vaul drawers, and closes on runtime
  switch or unmount. `CurrentSessionRelationsChip` hides `Parent…` when `readOnly` is true.
- Read-only sessions require authoritative root grants matching the current Meta machine. Mount only the independent reader, preserving preferences, Markdown and references. Never expose machine controls or management. [Boundary](../../../../../specs/session-access.md).
- Read-only views preview pending `ask_question` prompts via `pending-permission-queue.tsx`, never `FloatingPermissionRequest`, `PermissionPrompt`, or `usePermissionResponse`.
- Window-top history headers reuse the shared drag-region helper and exempt interactive controls, so workspace drag strips cannot cover their buttons.
- Keep question drafts on navigation and IME Enter; show failures.
- Markdown copy uses `buildConversationMarkdown`, not `buildReplayPromptFromHistory`:
  keep prose whole, cap thinking rather than drop it, toast every omission, and
  include the selected message regardless of ACP fork support.
- Read ACP capabilities via `useResolvedMachineMeta()` and selectors via
  `useSessionAcpSelectorContext()`; never recompute options in the composer.
- Rendering changes mostly belong in `../ai-gui/view.tsx`; the conversation
  list is vertical-only; wide content owns its scroller.
- Optimistic forks (`use-optimistic-session-fork.ts`) await `docReady` and `metaReady`, abort Send Gate on unmount, mint fresh IDs on worktree-saga retries, and retry sync errors without resending `session/fork`.
- All quota surfaces (`SessionUsagePopover`, `AgentQuotaHoverCard`, Harness/Slash Hub rows) report unified `% used` copy, bar/ring fill, and strict `>` `QuotaTone` thresholds (`>75%` warning, `>90%` critical) via `lib/session-usage.ts` (`buildAgentQuotaDisplayWindows` never fabricates missing windows), never mixed remaining/left phrasing. Desktop strips show 5h/Weekly only with ample room or `<15%` remaining (`>85%` used); otherwise Context only.

## [Run config and Agent Roles](../../../../../.agents/docs/sessions-run-config.md)

- A Role never falls back: `machineId + agentConfigId` are exact, and an
  unavailable one stays listed, disabled, with its reason. A draft authorizes the
  whole Role; an existing session applies only its run config.
- A Role IS the whole configuration: other knobs are inert;
  `DesktopPermissionModeButton` is absent when permission is pinned; moving a
  knob unnames the Role without clearing values.
- Selection flows through `useAcpSessionConfigSelectionState`, a pure derivation:
  never store the resolved selection or reconcile it in an effect (#185).
- Freeze `agentRoleId` + `agentRoleRevision` into the Turn `inputConfig` on send;
  `SessionMeta.agentRoleId` is creation provenance and is never rewritten.
- Two durable authorities: the latest accepted/queued Turn `inputConfig`, and
  `SessionDoc.acpRuntimeConfig` fenced by `userTurnId`. Apply that baseline only
  to unedited composer fields, never infer runtime config from a permission
  click, and freeze a non-Plan mode for explicit execution actions.
- `AgentRoleDetailPane` is the ONE pane that reads a Role and shows only what it
  pins; `AgentRoleEditorDialog` is the one editor. When the pane cannot fit,
  `ComposerAgentRolePanel` puts agent · model on a second line instead.
- Mid-session agent switching flows through `useSessionAgentSwitch` and `ComposerAgentState`, scopes Role drafts per switch target, clears staged switches on scheduled send, resolves base identity (`pendingSends > mq > history > SessionMeta`), locks `queuedEdit` to its agent/commands, and derives `forkBlockedByAgentSwitch` in `useSessionDocSyncState`.

## [Live status and dispatch](../../../../../.agents/docs/sessions-live-status.md)

- Presence owns Working/Waiting UI, not `SessionMeta.status`, `lastRunningSeen`,
  or CLI dispatch pointers.
- Only derived activity: dispatched-but-not-started; use durable turn time, stop at 30s.
- Without presence, queue behind unfinished turns. Keep index-based Stop available. Never relight Working.
- Busy composer without authoritative steer uses Queue.
- Offer Interrupt & Send (`interrupt: true`) for queue head or paused drafts regardless of Steer.
  Preserve head ID. Reissue paused drafts only explicitly.
- Uploads: [contract](../../../../../specs/composer-send-during-upload.md).

## [Composer info bar](../../../../../.agents/docs/sessions-info-bar.md)

Follow the linked composer contract for cluster visibility, stage interaction,
preview admission, repository-action priority and workspace diff presentation.

## [Session status slot](../../../../../.agents/docs/sessions-auto-review.md)

- One priority-ordered status slot (browser-offline > machine-removed >
  machine-offline): states hand off, never stack; machine-offline never blocks
  sends; doc-stream degradation is never re-added.

## [Render cost](../../../../../.agents/docs/sessions-render-cost.md)

- Reuse controller; lazy-mount child bodies.
- Never subscribe page-level `activeSession` or message rows to Code Collab
  file-index Flock state or full `sessionMetaAtomFamily`; select what a row uses.
- Session-switch reset stays in the render-phase branch of `session-detail.tsx`;
  no second `useEffect([sessionId])`.
- A RESTORED side-panel state must not animate: bump `sidebarRestoreSeq` in the
  same commit as any non-user `isSidebarOpen` write.
- "Current branch" copy uses `SessionMeta.branchName` only.
- PR summaries: shared lifecycle reads, no UI writes/API grants; local PRs open externally.

## [File surfaces](../../../../../.agents/docs/sessions-file-surfaces.md)

- Changes pages local v3 Branch lists and collects legacy manifests. Hidden
  views cancel paging. Live totals require every root. Load bodies on demand.
  Historical Turns skip watches and use on-demand reads when available.
- File actions use `hooks/use-session-file-actions.ts` + `lib/session-file-actions.ts`;
  never duplicate capability checks or expose unavailable local-host actions.
- After file-link indexing fails, release its cache lease until the conversation
  reappears. Files and Changes retry independently.
- Mobile Changes starts at the shared file list; exact file/comment links open diffs.
  Retain diffs on Back; preserve drafts/expansion/focus. Viewport-gate bodies,
  pause hidden reads and use shared parse Workers for multi-file cache misses.
- Local paths use the OWNING machine's workspace root + workspace-relative path;
  `lib/session-local-file-path.ts` rejects absolute/`..`.
- Static viewer shells; Office engines load on activation/idle; pause hidden video.
  PDFs: 64 KiB ranges, 8 MP canvases, bounded local document cache; retain bundled Worker entry/export.

## [Stories](../../../../../.agents/docs/sessions-stories.md)

- Stories render real components and only mock data; appearance lives in production.
  Keep stories minimal; verify UI changes in the app.

Automation identity markers follow [their source rules](automation/AGENTS.md).
