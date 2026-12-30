# apps/electron/src

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and `apps/electron/AGENTS.md` also apply. Build, packaging,
native-dependency, and OSS-composition rules stay in `apps/electron/AGENTS.md`.

## Module boundaries

- `src/main/index.ts` owns pre-application startup and the cloud desktop lease;
  `application.ts` owns lifecycle wiring, IPC registration, and dependency injection.
  Keep credential stores and business imports behind dynamic imports so `out/main/index.js`
  emits no pre-startup local `./*.js` Rollup chunk; `app-server-bridge.ts` imports
  `tryReadLocalDaemonRunFile` from the pure leaf `@lody/shared/node/local-daemon-run-file`
  (`node:fs` and `zod` only).
  Pre-ready APIs stay in `desktop-bootstrap`; buffer launch URLs before any await.
  Quit retains ownership if the embedded CLI has not confirmed exit.
  Nightly reserves the CLI Host before application import and passes that identity
  to `CliService`; worker stop/restart and control-only mode must not release it.
  Stable/local keep their external-runtime policy.
- Put domain services in `src/main/services/*`, and IPC handlers and input validation in
  `src/main/ipc/*`.
- Exported helpers in `src/main/services/e2ee-recovery-vault.mts` are also consumed across repository boundaries by external test harnesses; retain backward-compatible parameter overloads until external callers migrate.
- Main starts, awaits and signals processes only through `@lody/shared/node/process`
  (never `child_process` or `kill`); `check:cli-process-boundary` enforces it.
  Rules: [process layer](../../../packages/shared/src/node/AGENTS.md).
- Main-process-only helpers belong in `src/main/utils.ts`. Put cross-runtime types and
  pure logic in `@lody/shared`; shared Electron IPC contracts live in the narrow
  `@lody/shared/electron-ipc` export.
- Electron main and preload code must not import runtime values from the
  `@lody/shared` root barrel. Use a narrow subpath so Node bundles do not pull in
  renderer modules or `loro-crdt` WASM.
- Invoke signatures come from `IpcService` classes and `register-services.ts`; every
  public method carries `@IpcMethod()`. Do not restore handwritten invoke contracts or
  per-method preload lists. `packages/components` imports inferred service types via
  `import type` only. Push/send maps stay in `@lody/shared/electron-ipc`. Preload
  exposes `{ invoke, on, send }`, gates invokes by `preload/ipc-invoke-policy.ts`,
  and keeps push/send allowlists; only `e2ee` lists explicit methods, derived from
  `E2eeIpc` by `e2ee-account-runtime.test.mjs`. There is no `window.api`. Validate
  foreign input at the IPC boundary.
- Before changing app-server bridging, `UI_CLIENT_ALLOWED_E2EE_ACTIONS`,
  `E2EE_BRIDGE_ALLOWED_METHODS`, or `WorkspaceStreamsPlane`, read
  [utility bridge](../../../.agents/docs/electron-app-server-utility-bridge.md).
  `UI_CLIENT_ALLOWED_E2EE_ACTIONS` must match `ui-allowed-e2ee-actions.json`
  one-to-one, `app-server-doc-bridge.test.mjs` pins explicit diffs against
  `preload/ipc-invoke-policy.ts` (`contentStreamGcToken` stays off when
  `metadataMode === 'external'`), and `create-workspace-runtime.ts` keeps `streamsV3`
  for plaintext cloud reads.
- The E2E client-loss probe (`e2ee.inspectClientLoss` and `e2ee.clientLossEffects`) is the
  only channel pair outside the service classes. Main registers it, and preload admits it,
  only for unpackaged `LODY_E2E=1` windows through the main-supplied argument. It stays
  read-only and returns counts, booleans and sequences without content, tokens or error text.
  [Decision](../../../.agents/notes/implemented/testing/2026-10-30-e2ee-client-loss-probe.md).
- Preload runs under the renderer CSP. Zod schemas used there must pass
  `{ jitless: true }`; do not add `unsafe-eval` to accommodate Zod's JIT path.

## Renderer and window integration

- Only factory-registered product windows may invoke product-window IPC. Dialogs,
  embedded browsers, navigation and close actions belong to their source window;
  auxiliary windows must not overwrite the primary window's persisted view state.

- Devbar is off by default; hidden Developer Mode enables it, while
  `LODY_DEVBAR=true` is automation only. Keep data in memory; MCP/Terminals
  share that switch. GPU means process CPU/RSS, never hardware usage/VRAM.
  Runtime heap is approximate; only the startup override enables precise readings.

- Generic update metadata may carry localized Markdown under
  `vendor.lodyChangelog.locales.{en,zh_CN,zh_Hant,ja,ko,es,fr,ru}` beside `releaseNotes`.
  Main validates and bounds these strings in `ElectronUpdaterState`; renderers use
  the safe Markdown renderer, never raw HTML.
- React root callbacks persist fatal IPC diagnostics; ErrorBoundary owns caught-error
  UI and PostHog. Deduplicate errors; report mounted only from a committed layout effect.
  Keep hang capture local and bounded, Wait tied to active stalls, and stack opt-in
  limited to trusted product main frames.
  Contract: [renderer recovery](../../../specs/renderer-fatal-recovery.md).
- A CLI-armed reset (`lody app reset-cache`) is consumed once, before any window
  loads. `hard` is applied natively here because the renderer may not boot; `cache`
  is handed to the renderer exactly once, because only it can spare the Shortcut
  outbox and individual localStorage keys. Spec: `specs/desktop-local-reset.md`.
- Theme changes must also update the native window color in `window-theme.ts`.
  OS appearance changes while `themeSource` is `system` must retint chrome and
  notify the renderer (`app.nativeTheme`). On macOS also subscribe
  to `AppleInterfaceThemeChangedNotification`; Chromium `matchMedia` and
  `nativeTheme.updated` often miss Control Center switches.
- Frameless window drag is per-panel, not a root overlay: each column's top
  header (or a same-height `WindowDragStrip` when there is no header) is
  `-webkit-app-region: drag`. Interactive descendants use `app-region-no-drag`.
  Dialog and alert-dialog overlays mount the strip themselves. Hide those
  regions in native fullscreen. Windows caption buttons stay an OS overlay
  (`MAIN_WINDOW_TITLE_BAR_OVERLAY_HEIGHT`), measured by `--window-caption-*`:
  right-edge headers pad by its width, full-window overlays start below it.
- Compact the native macOS buttons only while the 60px navigation rail is visible.
- The onboarding window must be native Light before its first renderer paint; normal product windows start from the committed theme ([main/AGENTS.md](main/AGENTS.md#startup-theme)).
  An automatic login launch may suppress the initial product window, but onboarding and deep-link launches must remain visible during normal product use. Unpackaged E2E windows are the exception: unless `LODY_E2E_SHOW_WINDOW=1`, they stay hidden (including across `focusMainWindow` / deep-link / warm-window / target presentation), suppress macOS Dock and app activation (`prohibited`), and always disable background throttling.
- `sessionControl.send` streams intermediate responses on `sessionControl.response`
  keyed by request id. The renderer subscribes before `invoke`, removes the
  listener after settlement, and treats only the final response as completion.
- Product renderers frame only Today's YouTube no-cookie and X post players beyond local
  previews (`frame-src`); a Today companion window admits only those subframe navigations
  and sends their popups to the system browser. YouTube player requests carry the app id
  as Referer because a packaged `file:` renderer sends none (`embed-frames-core.ts`).
- Before changing public-browser routing, isolation or its callers, read
  [the service boundary](main/services/AGENTS.md#public-browser).
- Image preview export (`services/image-export-service.ts`) keeps native menus,
  clipboard, and save dialogs here because only the renderer holds the `blob:` URL.
  Bytes cross once after selection; naming/filter logic stays in `image-export-core.ts`
  for Electron-free tests. `context-menu.ts` yields to it on images.

## Local file resources

- Local attachments carry machine identity, a path and display metadata; Electron
  must not register, resolve or inherit reference IDs or submission bindings.
  Original files use their paths directly without preparation IPC. Only generated
  bytes enter attachment preparation and remain staged until it returns the durable path.
  Read paths through the existing machine-authorized local file boundary. Image
  snapshots keep their separate preparation and resolution protocol.

- Markdown link discovery uses the shared resolver after disk-machine validation.
  It returns identities without resources; the selected path is reauthorized on read.

- Electron previews local files directly after matching the target to its on-disk
  machine identity; never require daemon liveness or protocol metadata. Relative
  paths need the original workspace root; never guess a substitute. Remote paths
  stay remote. Never expose filesystem paths in resource URLs. `local-file-resource.ts` issues opaque renderer-lifetime
  capabilities, bounded per renderer, revoked on navigation/destruction.
- Each resource read opens a regular file without following a substituted symlink
  and checks device/inode/size/mtime/ctime before and during reads. Replacement or
  modification invalidates the preview; no mixing revisions or writes through resources.
- Text above the editor budget uses fixed bounded Range requests. Binary uses raw
  streams with backpressure/cancellation; PDFs stay binary `application/pdf`, and
  cross-origin readers can inspect `Accept-Ranges` and `Content-Range`.
  Raster header dimensions bound decode cost.
  The scheme never bypasses CSP, executes file content, or authorizes a remote RPC.
- Direct HTML preview (`local-html-preview.ts`) is the one exception: when opened,
  it serves local regular files from a random per-preview `lody-html-preview://`
  origin (scripts run when `allowScripts` is set). Preview frames cannot navigate
  off that scheme and receive no permissions, and tokens share the resource owner's
  lifetime. The fixed `lody-html-preview://static/index.html` endpoint serves only
  the sandboxed bootstrap. It grants no file access or cross-document navigation.
