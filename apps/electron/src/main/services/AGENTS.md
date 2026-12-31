# Main services

History watch deadlines include owner wait plus ordinary read allowance;
ordinary control reads keep their shorter deadline.

App icons are packaged macOS only. `app-icon-service.ts` owns preferences and serialized native apply; renderers send catalog IDs only. Never edit signed resources or the development Electron bundle. Finder metadata affects strict validation; see [icon decision](../../../../../.agents/notes/implemented/feature/2026-09-23-macos-app-icons.md).

After delivery, retain native notifications until click/close/failure.
`NotificationService` owns references; `notification-delivery.ts` releases them.
IPC success is not dismissal.
See the [lifetime fix](../../../../../.agents/notes/implemented/bug-fix/2026-09-20-notification-click-lifetime.md).

Read macOS notification permission in the main app with UserNotifications.
Chromium permission does not establish system authorization. Reading Preferences
must never prompt. After a denial, direct explicit attempts to enable notifications
to the current installation's System Settings page.

Window badge reports replace absolute contributions; always apply repeated values,
including zero. Discard a contribution when its renderer crashes or navigates to a
new document, as well as when the window closes. Renderer reconciliation must not
cause another bounce while permission waiting remains nonzero.

Devbar defaults off; only the primary window's hidden Developer Mode control or
automation `LODY_DEVBAR=true` enables it. Keep loopback binding and renderer CSP.
Enabling exposes aggregate MCP and Terminals with local shell/subprocess access;
disabling removes both capabilities.
Do not add filesystem management, code-server, non-loopback binding, or remote
access without a new capability/security decision in the owning
[Spec](../../../../../specs/desktop-devbar.md) and
[Agent Note](../../../../../.agents/notes/implemented/feature/2026-09-16-devbar-hub-ui.md).

The disk-full guard (`storage-guard.ts`) requires a failed Lody write AND low space
on a Lody data volume. Space alone never blocks. Only relaunch/quit clears it;
background agents keep running
([decision](../../../../../.agents/notes/implemented/feature/2026-10-22-desktop-disk-full-guard.md)).

## Public browser

- `PublicBrowserService` (`services/public-browser-service.ts`) uses hostname-text
  engine routing only (no DNS/network guard; see
  [sessions-browser.md](../../../../../.agents/docs/sessions-browser.md)). Enforce
  `parsePublicWebUrl` on `will-navigate` AND `will-redirect` (covering 3xx hops),
  and keep agent-authored private-LAN refusal in `session-browser-panel.tsx`. Bring a
  network guard back if a non-human reader (agent DOM/screenshots/preload) is ever added.
- All public-browser views and OAuth popups share `PUBLIC_BROWSER_PARTITION`
  (`persist:lody-public-browser`), strictly isolated from `session.defaultSession` and
  cleared on `hard` local reset (`local-reset-service.ts`). Strip `Electron/` and `Lody*/`
  UA tokens on that session, share `PUBLIC_BROWSER_WEB_PREFERENCES` with popups, apply
  `will-navigate`/`will-redirect` routing to popups (`about:blank` or `public-web` only),
  and route context-menu navigation through `goBack`/`goForward`/`reload` so
  `navigationSequence` stays accurate.
- `BrowserCookieImportService` (`browser-cookie-import-service.ts`) MUST NEVER access
  macOS Keychain during `listProfiles()` and MUST NEVER return cookie plaintext over IPC.
  Scope imports/clears via the full Public Suffix List (`tldts` with ICANN + private
  suffixes; unregistrable/IP/bare-suffix hosts stay exact-host-only). Skip partitioned/
  container cookies (`top_frame_site_key` / `originAttributes` non-empty), convert Firefox
  schema >= 16 millisecond expiries to seconds, read temp WAL SQLite snapshots, verify/strip
  Chrome v24 32B `SHA-256(host_key)` prefixes, omit `domain` on host-only cookies, and fence
  post-import/clear reloads on view identity + `navigationSequence` + `committedUrl`. Never
  probe Safari TCC storage or Windows Chromium `v20` App-Bound decryption.
- Docked `WebContentsView` focus acquires a revocable lease from
  `window-shortcuts.ts` (never on detached passthrough windows), releases it on
  blur, hide, reparent, re-home, or destroy, and consumes docked plain `Escape`
  before forwarding keyboard interaction signals.
- `PublicBrowserService` is app-owned across windows and keeps `ownerWindow`
  distinct from an explicit `hostWindow` (never falling back silently when
  `targetWindowName` is missing or unknown). Gate interaction events on
  `hostWindow.isFocused()`, re-home views on companion `close` before native
  window teardown, and never dispose a healthy view on transient bounds errors.

Product-window `beforeunload` vetoes show native Stay/Leave confirmation (`../renderer-unload.ts`). Leave ignores only that document's veto. Quit closes windows before relays or CLI; Stay cancels quit. Unanswered prompts cancel quit after fifteen seconds and retain the window; Leave starts a fresh fifteen-second closing budget. Navigation, cancellation, and destruction invalidate late answers. Non-quit close/reload stays unchanged. Hung or dead renderers are destroyed so quit stays bounded; never bypass unsaved-editor guards or destroy a normally closing window. Relaunch (`../relaunch-intent.ts`) calls `app.relaunch()` only at `will-quit`; a cancelled quit settles `cancelled` and withdraws any armed reset. Relaunching quits the embedded CLI: never make it a default recovery step.

Quit bounds each renderer closing attempt and main-owned resource drain to fifteen seconds.
Unload diagnostics use fixed unsaved-editor, pending-send or unknown categories.
Unconfirmed work keeps its original owner until main exits. Log it, give a
presence-only warning marker at most one second to persist, then exit nonzero
without terminal reporting UI. Next launch delivers a nonmodal native notification; failed
delivery retains the marker. Never replace custody or clear pending writes
on a waiter deadline. CLI and shell process owners must still confirm release
before main can terminate. Quit diagnostics name phases, never credentials or causes.

## Auto-update

- Sparkle load failure falls back to electron-updater. Sparkle UI stays silent; progress and ready state flow through `ElectronUpdaterState`. While a Sparkle update awaits restart, manual `checkForUpdates()` cancels it and re-checks, and the periodic feed poll does the same only when a newer release appears so long-running macOS sessions skip intermediate versions. Packaging rules live in [Electron guide](../../../AGENTS.md).
- Linux `.deb` installs use `app-updater-linux-install.ts`, never electron-updater's `DebUpdater`, whose `spawnSync` blocks main during the polkit prompt. Spawn asynchronously, quit only after exit zero, and treat signalled exits as failures. On success, arm `relaunch-intent.ts` with `/opt/<productName>/<executableName>` when executable (else default relaunch). AppImage stays on electron-updater.
- A downloaded package outlives a failed check or install. While
  `downloadedFile` is set, `recordError` keeps `phase: 'downloaded'`; dropping
  to `error` hides the sidebar banner and the About install button, which are
  the only ways to retry.

LoginShellCache Layer owns the shell environment; getUserShellEnvCachedLegacy
is launcher-only. After renderer unload approval, quit awaits application disposal
and CLI exit. Retain failed process owners for quit/recovery; never substitute null
or bind replacements before release. After a failed quit, retry owners once before rebuilding
the shell and relays and reopening a product window; unresolved owners use the localized
quit/retry dialog. See the
[decision](../../../../../.agents/notes/implemented/architecture/2026-10-10-effect-login-shell-probe.md).

## App-server runtime and local sockets

- `AppServerRuntime` uses discriminated-union FSM types (`RuntimeState`, `ServerOwnershipState`, `HostSlotState`, `UpgradeStatus`, `RecoveryState`, and `AgentSubsystemState`) so active resources exist only in `ActiveRuntimeState`; keep `BUG-020` cookie coverage in `app-server-runtime.test.mjs`.
- Only ordinary host session requests may reuse a [recent cookie verification](../../../../../.agents/notes/implemented/bug-fix/2026-12-29-desktop-roost-message-latency.md). Keep origin, cookie, generation and expiry checks. Forced refresh and CLI credentials bypass reuse.
- Share Electron-free local socket primitives (`LocalTerminalChannel`, `LocalDataPlaneChannel`, `createBoundedJsonLineSplitter`, and Zod frame parsers) from `local-socket-channels.ts` across `app-server-bridge.ts`, `terminal-relay.ts`, and `loro-data-plane-relay.ts`. See [utility bridge](../../../../../.agents/docs/electron-app-server-utility-bridge.md).

## E2EE runtime

Read [M1](../../../../../.agents/notes/implemented/architecture/2026-10-21-e2ee-m1-runtime-boundaries.md),
[M2](../../../../../.agents/notes/proposed/architecture/2026-10-22-e2ee-m2-product-integration.md),
[join](../../../../../.agents/notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.md),
[machine](../../../../../.agents/notes/implemented/architecture/2026-10-26-e2ee-machine-pairing-journal.md)
and [bootstrap](../../../../../.agents/docs/e2ee-workspace-bootstrap.md).
Fence opens/late D03 registration by identity/generation; pin D03 before signing.
Workspace custody; reset binds account/generation; recheck after lock/drain before archive.
No network or proxy lookup under locks; drain before release. Bad keys allow ledger open; core repairs.
Account turns share the barrier and lock only their directory; switch, close, cleanup, and reset hold it exclusively, draining and fencing turns without re-entry.
Recovery keeps completed anchors; unfinished rebinding needs verified same-device admission and archived originals.
`desktopE2eeHasWorkspaceIdentity` answers false only for `missing-binding`; an unreadable identity fails, so a vault replacement stops before reserving instead of leaving it out.
Isolate verification/storage errors; bad input keeps readers.
Originals precede feed/pin; compare overlaps, retain checkpoints, await history.
Compaction failures warn only; retry after 64 records, keeping originals/pins.
Conflicts refuse fallback. Failed close retains its fence; report restart-required.
Opens join one closing drain outside the lock (`openWithDrain`); `WorkspaceReaderRegistry` tracks refcounts and `senderEpoch`, keeping newer pages across stale teardown and detaching empty workspaces under the lock (`detachWorkspaceIfEmpty`) before draining outside.
`power-state-broadcast.ts` owns the 2s wake coalescer (`subscribePowerLifecycle`): E2EE binds once at IPC registration, `e2ee-key-delivery.mts` aborts only pre-sleep rounds (`startedAt <= sleptAt`) and retries in-fiber, and `e2ee-runtime.mts` clears `currentRoundMailbox` on exit.
Fixed cloud refs; auth/bound/abort; fence late disposed calls. Keep uncertain bytes; raw/SDK causes stay in main.
Verified reads beat lost ACKs; cleanup keeps admission. `e2ee_staging_invalid` and `e2ee_staging_corrupt` are terminal.

Consent pins exact verified proofs/session/record/requestId/keys/credentials/pins.
Missing credentials block approval; never export them. Failed begin stays discoverable.
Archive terminal/foreign attempts, including pin-only+relay; fence same-request
unknown/admitting. Retain installed origins, other sessions and primary/cleanup causes.
Retirement needs exact superseded socket receipt and atomic all-null local match;
fresh sessions need consent. Unsigned staged material stays pending across windows/retries
until verified admission/history settlement (including revocation); see [rationale](../../../../../.agents/notes/implemented/bug-fix/2026-10-27-e2ee-local-pairing-recovery.md). Verify pinned endorsement/self-admission before snapshot binding/pin/cursor; allow sparse positions. Keys use verified mailbox/history; committed epochs may use staging. Staging read
denial/I/O cannot gate mailbox receipt. Show file protection; socket timeout stays pending. Await CLI current-key install.

Only rotate resumes candidates. Keep errors transport-free.

Content frames at most four epochs ahead or from an unknown current-epoch author open as retryable `key-pending` (same bound in portable sessions); further-ahead frames keep their original failure, and content-adapter refresh catches up at most once per interval.

`e2ee-iroh.mts` lives with its workspace entry and follows [these rules](../../../../../packages/iroh-native/AGENTS.md).

Machine sharing (`packages/e2ee-machine-sharing`) passive inspection uses existing entries only (never `openWorkspace`/`readMachineSharing`); counts are diagnostic. Policy errors stay scoped; invalidate sharing before exposing changed heads/counts while unchanged ingest keeps freshness; narrow methods keep secrets in main ([policy](../../../../../.agents/notes/implemented/architecture/2026-10-28-e2ee-machine-sharing.md)).

[Device replacement](../../../../../.agents/notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.md#desktop-host) requires verified revocation, matching account/genesis/membership and verified admission. Drain before switching custody and approval atomically.
