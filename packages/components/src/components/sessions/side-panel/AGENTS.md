# Side panel

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only. Ancestor rules in `../AGENTS.md` apply; cross-module implementation details live in `.agents/docs/sessions-side-panel.md`.

## Single authority and type invariants

- `SIDE_PANEL_REGISTRY` (`registry.ts`) is the single source of truth for panel cardinality (`singleton`, `keyed`, `multi`), split eligibility, detachability, `keepMounted`, persistence, `redockOnDetachedClose`, and detached window defaults. Derive kind subsets and persistence schemas from it rather than duplicating hardcoded kind sets.
- Use `parseSidePanelTabId`, `createSidePanelInstance`, and `normalizeSidePanelInstance` so singleton kinds always use their canonical bare ID (`files`, `changes`, `pr`), multi-instance kinds use bare or `<kind>:<token>` IDs, and `SidePanelTabSplit` only holds two distinct, open, docked, splittable tab IDs.
- Keep the desktop side-panel shell (`desktopPanelShell` in `session-detail.tsx`) free of trapping stacking contexts (such as `isolation: 'isolate'` at `z-index: auto`) so `SessionSidePanelTabBar`'s `z-index: 20` header rises above `WebWorkspaceLayout`'s `z-index: 10` Electron `WindowDragStrip` and remains clickable.

## Detached windows and destructive-close safety

- Programmatic popup closes (Dock Back, parent session switch, opener `pagehide`/unmount) must register the popup in `programmaticClosePopupsRef` before calling `popup.close()` so `pagehide` never triggers `onUserClosedDetachedWindow`.
- Closing a detached OS window must re-dock any `redockOnDetachedClose` panel (Side Chats, whose tab close permanently deletes the durable child session) and any dirty file editor rather than closing or discarding them. Bulk "Close other tabs" must likewise skip Side Chats and prompt before closing dirty files.
- Components rendered inside a detached `PopupWindowShell` must bind DOM events, fullscreen checks, observers, and `MessageChannel` to `usePopupWindow()?.ownerWindow` / `ownerDocument` rather than global `window` / `document`.
- Foreign-document hosts (`host.ownerDocument !== document`) must bypass main-document `moveBefore` iframe parking caches (`managed-preview-frame-cache.ts`, `device-preview-cache.ts`), evict any parked main-document frame for that key so live streams do not linger off-screen, and create document-owned iframes directly.
- Companion `about:blank` windows in Electron (`apps/electron/src/main/companion-windows.ts`, `detached-panel-windows.ts`) belong to their opener window's lifecycle: main enforces navigation lockdown, skips owned companions during quit-unload confirmation (their owner gates unload and destroys them), and ignores reload shortcuts on them. `PublicBrowserService` keeps `ownerWindow` distinct from `hostWindow`, rejects unknown `targetWindowName`s instead of silently falling back to `ownerWindow`, re-homes views on companion `close` before native window destruction, and never disposes a pre-existing healthy view on transient bounds errors.
