# `lib/commands` command and shortcut system

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

This directory is the source of truth for application-level shortcuts, the command
registry, the command palette, and keyboard-shortcut settings. Local interactions such
as dialog Escape, list j/k, or composer Submit stay in their component key handlers.

`KeyScope` lets local and application-level shortcuts negotiate ownership. For example,
when a rich-text editor owns focus, Cmd+B must format text rather than toggle the
sidebar. A scope is not a command: it is not listed, configurable, or executable. It
only tells global dispatch to yield for events originating in its subtree.

## Invariants

- `when()` is the sole command-availability predicate. Both palette visibility and
  dispatch honor it; do not add screen-specific filters elsewhere.
- `built-ins.ts` registers `when: () => false` placeholders so configurable shortcuts
  remain visible when their real component is unmounted. A mounted implementation
  shadows the placeholder and removal restores it. A command that belongs to an
  experiment is not a built-in: its placeholder is registered by an always-mounted
  component of that experiment, before the routes, so it is listed only while the
  experiment is on and never masks the mounted command.
- The registry is a per-id stack. Multiple `register` calls push implementations and
  the most recently mounted one wins. Hidden retained tabs/toolbars must pass
  `enabled=false` to `useCommand` or they can shadow the active surface.
- Binding-level `when` limits only the default binding. User overrides do not inherit
  it. Command-level `when` limits the command through every execution path.
- `useKeyScope(id, ref)` registers a scope and automatically removes it. Dispatch finds
  scopes containing `event.target`, preferring the innermost. A matched scope yields all
  app shortcuts unless the command has `allowInTextInput: true`; `claims` narrows the
  yielded bindings.
- A scope that yields an event must not call `preventDefault`: the editor/local keymap
  still needs to receive it. This applies after a shortcut is rebound as well.
- `Mod` means Command on macOS and Control elsewhere. Parsing, matching, event normalization,
  and formatting use `@tanstack/hotkeys`; do not introduce another binding grammar.
- `layout.toggleZenMode` owns `Mod+.` outside editors. Monaco claims that binding
  locally for Quick Fix, so the app command must yield while focus is in its subtree.
- Dispatch ignores keydowns still composing in an IME; the input method owns them
  (Enter commits CJK candidates) whatever binding they match.
- Alt+letter matching and recording must use `event.code`; macOS `event.key` may be a
  generated glyph such as `∫`.
- Shortcut capture pauses dispatch. It finishes after the last modifier is released and
  keeps a one-second settle window because macOS may suppress letter keyup while
  Command remains held.
- User bindings are per-device localStorage state shared by every renderer window.
  `CommandShortcutHost` owns the renderer lifecycle, TanStack Hotkeys owns parsing/matching, and
  `user-bindings.ts` owns the storage subscription so changes take effect in all open
  windows. `[]` explicitly unbinds all defaults and `null` restores defaults.
- Docked browser preview focus (`preview-focus-capture.ts`) stays outside `KeyScope`
  because cross-origin iframes and native `WebContentsView`s do not deliver DOM targets
  to the host document and must yield even `allowInTextInput: true` commands, raw
  window keydown shortcuts, `useSidebarShortcutHold`, and Electron `native-tab-behavior`.
  `leavePreviewFocus` drops a lease passively without moving DOM focus; only
  `exitPreviewFocus` (Esc or the toolbar pill) restores focus to Lody. `managed-iframe`
  leases sync `app.setPreviewShortcutPassthrough`; `native-web-contents` leases never
  re-drive main because `PublicBrowserService` already owns native view focus.
- `session.openSlashHub` binds bare `/` (`allowInTextInput: false`) and is registered
  centrally by `ChatLanding` (non-mobile, non-embedded) and `SessionDetail` (routing
  strictly to `activeTabSessionId`, mirroring `session.focusInput`), never per composer—so
  side-panel or detached-window composers cannot hijack main-window `/`.
  `shouldTriggerGlobalSlashComposer` stays on the binding-level `when` so user-rebound keys
  still run, checks both `event.target` and `document.activeElement`, and yields to editable
  targets, code/Today editors, open modal/menu layers, IME composition, modifiers, and
  preview focus leases; `canOpenDesktopSlashHubForElement` also rejects composers in other
  `ownerDocument`s or hidden/inert subtrees.

## File responsibilities

- `registry.ts`: registration stack, execution policy, scopes, user overrides, and conflict
  lookup. It does not own browser event listeners.
- `shortcut-host.tsx`: the single renderer-level hotkey listener and storage-subscription
  lifecycle. Mount it once through `AppInitializer`.
- `shortcuts.ts`: `COMMAND_SHORTCUTS` defaults plus the renderer display mirror for OS
  global shortcuts. `@lody/shared`'s `GLOBAL_SHORTCUT_DEFAULTS` owns global ids and
  bindings.
- `key-matcher.ts`: the narrow platform adapter around TanStack normalization and matching.
- `key-capture.ts`: interactive recording, DOM physical-key normalization, and registry pausing.
- `built-ins.ts`: palette toggle and placeholder registrations.
- `user-bindings.ts`: validated localStorage persistence and cross-window subscription.
- `format.ts`: platform-aware binding/part presentation.
- `platform.ts`, `types.ts`, `use-commands.ts`, `palette-state.ts`, and `index.ts` provide
  runtime detection, contracts, React registration helpers, state, and exports.
- `preview-focus-capture.ts`: docked preview focus lease store (`managed-iframe` vs
  `native-web-contents`), main-process passthrough sync, and `app.previewFocusExit` dispatch.

## UI wiring

- Command palette: `components/commands/command-palette.tsx`,
  `command-palette-view.tsx`, and `fuzzy-match.ts`.
- Settings: `components/settings/keyboard-shortcuts-setting.tsx` lists every command,
  records bindings, detects conflicts, unbinds, and resets.
- Electron menu bridge: `components/electron-menu-handler.tsx` converts
  `lody:menu-action` IPC into `commands.execute()`, except window chords.
- Cmd/Ctrl+W is a native menu accelerator, not a registry command. Do not restore a
  `role: 'close'` accelerator and do not bind `Mod+w` in the renderer. Main
  `closeFocusedTabOrWindow` closes DevTools, then broadcasts
  `close-current-tab-or-window` to the main window. The shell
  (`desktop-tab-or-window-close.ts`) asks the top tab closer; session-detail
  registers one. No closer (Chat Landing and other surfaces) closes the
  BrowserWindow. The main-process `close` handler still hides on macOS instead of
  quitting. The chord is not listed or rebindable in keyboard settings.
- Developer Mode's pointer-aware close beta defaults off. When enabled,
  `semantic-action-router.ts` selects the innermost visible registered action scope
  from explicit open/select, clicks, keyboard input, and wheel intent. Plain hover
  requires 250 ms and cannot replace explicit ownership; async destination claims
  yield to newer deliberate input or resets. Hover/focus fallback cannot yield to
  window close while another close scope is visible. SessionDetail supplies the close handlers. Empty
  panels collapse and transfer focus; cancelled/blocked closes never try siblings.
  Open modal/menu layers block background close. Native browser ownership signals
  contain only browser id and input source, never page contents or typed keys.
  Keep the native accelerator and normal key-repeat behavior. See
  [semantic targeting](../../../../../specs/semantic-action-targeting.md).
- Composer send stays a local key handler. `session.sendSteer` is the configurable
  exception: unbound by default, registered by the visible session composer, and
  available only while that composer textarea has focus with no mention menu open.
  The local handler skips Enter events a command already prevented.
- Commands carry `titleKey`; palette/settings resolve it through i18n at render time.
- Desktop native Tab handling is in
  `apps/electron/src/renderer/src/native-tab-behavior.ts`.

OS-level shortcuts are registered by Electron even when the app is unfocused. Their
cross-process path is documented in [global-shortcuts.md](global-shortcuts.md).
