# Lody Electron

Lody desktop application built with Electron, React, and TypeScript.

The desktop pins Electron in `package.json` and requires macOS 13 or newer on Mac.
This runtime is compatible with the pinned DeepSeek Harness native loader;
see the [runtime compatibility decision](../../.agents/notes/implemented/bug-fix/2026-10-10-dsh-electron-runtime.md).

## Local Next experiment

Use the [Local Desktop runner](../cli-rs/README.md#local-desktop-desktop-next) for the isolated local conversation experiment. It builds the Rust app server and Wasm SDK before selecting the Next renderer; ordinary local and cloud builds keep their existing entry points.

- **Scope (isolated local plaintext dir only)**:
  - **Conversations & organization**: Local conversations, child sessions/relations, queue edit, Markdown rendering, edit-and-resend with verified attachments and quotes, live option-based approvals (including inline cards for active `waiting_permission` sessions; no polling, no separate `ask_user` prompt), and targeted terminate on an exact observed runtime/agent/turn snapshot.
  - **Attachments & drag-and-drop**: Chunked uploads promote only on explicit `Submit` and never auto-offer on reopen. On an indeterminate `begin` reply, the draft keeps its `inputId` and files without auto-retrying; `Resume` checks `status` first and replays `begin` with the same `inputId` only when confirmed absent (`stale`). Drag-and-drop in [ConversationPane.tsx](src/renderer/src/next/ConversationPane.tsx) accepts files only when connected, mutable, non-archived, idle, and modal-free (directories skipped with a notice).
  - **Display settings (K1)**: Device-scoped `localStorage` keys matching `packages/components/src/atoms/settings.ts` — `lody-language` (`en`/`zh`, falls back to system locale, preserves other stored language strings), `lody-terminal-font-size` (`9..=24` px, default `13`, live-applied in [TerminalPanel.tsx](src/renderer/src/next/TerminalPanel.tsx)), `lody-conversation-font-size` (`12..=16` px, default `14`), and `lody-conversation-wide-mode` (`boolean`). Each key saves independently via non-waiting Web Lock CAS, syncs across windows via `storage` events plus local subscribers, and resets per field ([SettingsPanel.tsx](src/renderer/src/next/SettingsPanel.tsx), [useSettings.ts](src/renderer/src/next/useSettings.ts)).
  - **Files (Code Collab v3)**: [FilesPanel.tsx](src/renderer/src/next/FilesPanel.tsx) pages directory/search results (`32`/page, `32`-cursor history), rejects mixed-revision or cyclic cursors, keeps empty advancing pages navigable, and shows `complete` / `partial` / `limited` coverage. Reads page at `32 KiB` (`24 KiB` inline budget); files `> 10 MiB` open as read-only `32 KiB` UTF-8 offset windows (`requireDigest: false`), and `mixed_eol` or integrity failures stay read-only. Staged saves track `saveId`; unconfirmed commits remain `unknown` with the draft preserved until verified.
  - **Agents, automation & tools**: Local Agent `rename` ([AgentsPanel.tsx](src/renderer/src/next/AgentsPanel.tsx)) updates only `name` + `revision` via CAS (actual edits clear the `setup` marker; see [Rust details](../cli-rs/README.md#local-desktop-desktop-next)). Session automation ([AutomationPanel.tsx](src/renderer/src/next/AutomationPanel.tsx)) exposes paginated activity history (`20` default, `50` max), sanitized wait inspection/CAS cancel, per-session settings (`<= 32` entries), and **only two** boolean flags (`recoverCapacity`, `archiveAfterMerge`) guarded by both `expected` and `expectedRevision` CAS. Also covers read-only Bots, role/prompt/schedule workflows (no recipe preview/install), safe local Git, MCP/Git-identity preferences, `@` project file suggestions, single-workspace `{ unread, waiting }` badge watch (deduped across windows, cleared on disconnect), allowlisted diagnostics, and optional `desktop-next-host-v1` lifecycle controls ([app-server-host-control.ts](src/main/services/app-server-host-control.ts), [next-runtime-lifecycle.ts](src/main/services/next-runtime-lifecycle.ts)).
- **UI behaviors & limits**:
  - **Visibility & auto-read**: [window-visibility.ts](src/renderer/src/next/window-visibility.ts) combines `app.windowVisible` (unknown = hidden) with `document.visibilityState === 'visible'` and never grants authorization. [auto-read.ts](src/renderer/src/next/auto-read.ts) requires visible, focused, idle, tail-visible state without open modals/popovers, errors, stale pages, or pending sends/edits; manual mark-unread suppresses it per window until the tail advances or clears.
  - **Sidebar, organize & model picker**: [SessionSidebar.tsx](src/renderer/src/next/SessionSidebar.tsx) supports inline actions, open-in-new-window, project/unread-only filtering, and cursor paging. [OrganizePanel.tsx](src/renderer/src/next/OrganizePanel.tsx) batches checked visible non-read-only rows frozen by ID (`<= 20`). [ComposerModelPicker.tsx](src/renderer/src/next/ComposerModelPicker.tsx) uses bounded cursor history and locks when disconnected/archived/busy/unready.
  - **Deep links & budgets**: [next-session-target.ts](src/main/next-session-target.ts) routes `<= 128`-byte root `session` IDs through `app.nextSessionTarget` (`null` workspaceId = omitted, never inferred; rejects `session://`, `tab`, credentials, ports, fragments, `%`, empty `&`, extra params). Deep links, visibility, and cached rows grant no access; external plugins/install, `nextCloud`, and non-isolated profiles remain rejected. For Meta catalog scans, cold Roost tail reads, legacy Loro read-only limits, and lifecycle preconditions, see the [Rust Local Desktop section](../cli-rs/README.md#local-desktop-desktop-next).
- **Commands**: `bash apps/cli-rs/scripts/check-next-desktop.sh`, `LODY_APP_SERVER_BIN=/abs/path/to/lody-app-server tsx apps/cli-rs/parity-e2e/next-host-lifecycle.mts`, and `node apps/electron/scripts/run-tests.mjs`.

## Cloud Next experiment

Enabled only when building with `VITE_LODY_PLATFORM=cloud` and `LODY_NEXT=1`; standard local and cloud builds keep `__LODY_NEXT_BUILD__` and `__LODY_NEXT_CLOUD_BUILD__` off. Common uses: account directory, plaintext/encrypted Roost history viewing, personal device pairing, and cloud text send/create with explicit receipt lookup.

- **Strict action separation**: `authorizeUiClientRpc` in [app-server-bridge.ts](src/main/app-server-bridge.ts) allows **only** `nextCloud` in Cloud Next builds (all local `next*` actions are rejected; no local paths or mixed local/cloud actions) and rejects `nextCloud` in Local Next builds. Credentials stay in main/Rust; renderers see only projected views and opaque IDs.
- **Pairing and limits**: `host/next-personal-pairing` runs solely in [next-personal-pairing.ts](src/main/services/next-personal-pairing.ts), parented to the caller window; secrets and codes never reach renderers, clipboards, args, or logs, and `scan` stays disabled without a trusted main entry. Read-only account details (profile, entitlement, usage on explicit click; masked email only, no raw IDs, credentials, or other-member usage) exclude governance, checkout/billing mutations, and local-path flows. UI never auto-retries; account change, close, or reload cancels active work.
- **Verify** (loopback fixture only): `bash apps/cli-rs/scripts/check-next-cloud.sh` and `node --test apps/electron/src/main/services/next-personal-pairing.test.mjs apps/electron/src/renderer/src/next/cloud-*.test.mjs`.
- **Links**: [electron.vite.config.ts](electron.vite.config.ts) · [CloudEntry.tsx](src/renderer/src/next/CloudEntry.tsx) · [desktop-next-cloud.spec.ts](e2e/desktop-next-cloud.spec.ts) · [Rust Cloud Desktop](../cli-rs/README.md#cloud-desktop-connected).

## Conversation links

All versions generate `lody://session/<id>?workspace=<id>`. In-app links stay in
the current installation; external links use the OS default selected in Settings →
About. Startup does not replace an existing default; packaged Windows fills an absent handler after first launch. Version-specific schemes remain for
explicit handoff and login callbacks. The shared packaging hook advertises both
resource and callback protocols; see the [deep-link contract](../../specs/deep-links.md).

## Recommended IDE Setup

- [VSCode](https://code.visualstudio.com/) + [Oxc](https://marketplace.visualstudio.com/items?itemName=oxc.oxc-vscode)

## Project Setup

### Install

```bash
$ pnpm install
```

Postinstall prepares the Electron binary. On macOS it builds Sparkle through its
own installer and compiles the notification permission module with Xcode's command
line tools and the active Node installation's headers. The main process uses this
module to read the running app's authorization from UserNotifications. For packaged
Mac apps, `eb-after-pack.mjs` builds it for the target architecture before signing.

SQLite and the embedded CLI native packages use their shipped Node-API prebuilds.
Installation does not rebuild them for an Electron ABI.
Packaging stages the target platform/architecture binaries and probes them before
signing.

### Open-source desktop development

From the repository root, build the embedded CLI and OSS renderer, then launch
Electron with the bundled CLI:

```bash
pnpm start:local
```

This is the normal OSS development entrypoint. Fully quit an existing Lody
desktop process before running it because Electron enforces a single running
instance.

`pnpm --dir apps/electron preview:local` is a lower-level smoke/e2e command for
an OSS build that has already been prepared. It deliberately skips rebuilding
and should not be used as the normal development command.

CLI diagnostics share `<data dir>/logs/<local date>.log`. The `cli-probe` scope
records failed runtime-state requests and recovery, including error type, duration,
PID and consecutive request failures; healthy polling stays silent. The count
includes startup/reconcile reads, so it differs from the supervisor's poll counter.
Use these traces with `cli-supervisor` state transitions to distinguish local probe
failure from backend reconnecting with an available runtime. See the
[identity investigation](../../.agents/notes/implemented/bug-fix/2026-10-11-sidebar-machine-order-stability.md).

### Test builds

For a local test artifact, run `pnpm --dir apps/electron build:app:test` after
building and syncing the embedded CLI. Run `pnpm check` separately. This explicit
entry uses `scripts/electron.vite.test.config.ts`, skips duplicate typechecking and
minification, disables source maps and compressed-size reporting, and targets
native modern renderer syntax. Outputs are isolated under `.test-build/electron/out` at the repository root and include `test-build.json`.
Main externals, renderer entries, CSP and native probes are preserved. These
artifacts are for tests; normal build and packaging commands retain the original
release configuration.

### Self-hosted cloud E2E

Build once with `VITE_LODY_PLATFORM=cloud pnpm --dir apps/electron run build:e2e`.
Without deployment values this uses `http://127.0.0.1:18443` as a placeholder and
enables Streams WebSocket by default. Launch the built `out/main/index.js` with
an isolated profile and `LODY_E2E_SELFHOST_URL` set to the Convex origin.
The headless Rust spec forwards this value into each isolated Electron launch.
Changing ports only requires a relaunch. Local and cloud builds share output
directories, so switching platforms invalidates the previous build.

For split origins set `LODY_E2E_SELFHOST_SITE_URL` for auth and the site, and
`LODY_E2E_SELFHOST_WORKER_URL` for the server and Streams. Both default to the
Convex origin. Use an explicit port on HTTP or HTTPS with `127.0.0.1` or
`localhost`, or HTTPS with a subdomain of `localhost`. Main rejects credentials,
paths, queries and fragments. Packaged and local builds ignore these overrides.

For local HTTPS, `LODY_E2E_CA_CERT` points to the PEM root CA that directly
signed the server certificate. Chromium and Electron `net.fetch` use this trust
only for the configured HTTPS hostnames across ports. Node and Rust transports
retain their own trust settings. Preload receives only endpoints. The CA path
and certificate stay out of the renderer bridge.

### Cloud builds and packaging

Builds default to `local`. An official cloud build explicitly sets
`VITE_LODY_PLATFORM=cloud` and `LODY_ENV=production` or `staging`, then runs
`pnpm --dir apps/electron build`. This also rebuilds and stages the cloud CLI.
Required values are `VITE_CONVEX_DEPLOY_URL`, `VITE_CONVEX_SITE_URL`,
`VITE_SERVER_URL`, `VITE_SITE_URL`, `VITE_ELECTRON_UPDATE_URL`, and `VITE_ELECTRON_UPDATE_CHANNEL` (`latest`,
`next`, or `nightly` matching the selected release).
Missing values fail the build; neither platform discovers deployment dotenv files.
Package through `pnpm --dir apps/electron package -- --production` (or
`--staging`) with the same platform and update values. Packaging checks the built
update config and release identity before invoking electron-builder. The Stable
macOS release checks that the Passkey provisioning profile includes the selected
Developer ID signing certificate before packaging. After signing and notarization,
it checks the embedded profile against the certificate that signed each archived
app. A mismatch stops publication of the desktop update.

Set `LODY_LORO_STREAMS_WS_ENABLED=1` (or `true`) when building Cloud Electron
to opt the renderer and the bundled daemon's presence and durable rooms into
Streams WebSocket. An unset
flag defaults to off. For compatibility, the Cloud build still accepts
`VITE_LORO_STREAMS_WS_ENABLED` when the primary flag is absent. For a standalone
daemon, set `LODY_LORO_STREAMS_WS_ENABLED=1` when starting it. The same value moves the
native engine's encrypted rooms to SSE when it is off.

Nightly candidates freeze the `LodyAI/Lody` main commit as `sourceSha`. Exported
build values use `LODY_SOURCE_SHA`, `LODY_NIGHTLY_BUILD_NUMBER`,
`LODY_BUILD_RUN_ID`, `LODY_BUILD_TIMESTAMP`, and the reserved
`LODY_NIGHTLY_VERSION`. A retry must restore its original candidate. Publication
keeps immutable artifacts and a recoverable metadata journal. Historical two-repository
records remain readable for recovery and version floors. Mobile publication
also uses the shared `.github/scripts/android-version-code.mjs` helper.

### Cloud browser login

Cloud composition uses a main-process login coordinator; the OSS composition never
starts it. System callbacks settle independently of renderer lifetime, and windows
subscribe to revisioned login snapshots. Organization hydration is separately
retryable and cannot sign the user out. See the
[login contract](../../specs/desktop-browser-login.md) and
[decision](../../.agents/notes/implemented/architecture/2026-09-17-desktop-login-coordinator.md).

Main authentication requests use Chromium networking after app readiness, retaining
Better Auth's credential storage hooks and cancellation. Certificate failures explain
which clock, network, or trust settings to check before starting a fresh attempt.
During a [slow session check](../../.agents/notes/implemented/bug-fix/2026-10-26-desktop-slow-session-refetch-sign-out.md)
the desktop keeps the account pending and distinguishes a [temporary credential fallback failure](../../.agents/notes/implemented/bug-fix/2026-10-20-desktop-session-fallback-errors.md)
from confirmed sign-out. Repeated Rust host lookups for the same verified cookie
share the answer for at most five seconds to keep [chat updates](../../.agents/notes/implemented/bug-fix/2026-12-29-desktop-roost-message-latency.md)
from waiting on a network request per read.

### Desktop performance bar

Devbar ships in Dev, Staging, and Prod builds and is off at each launch. In the
primary Desktop window, open Settings > About, double-click `Open Source Licenses`
to reveal Developer Mode, enable it, then select `Open Devbar`. The app starts the
loopback Hub and reloads that window through the Devbar-only renderer entry. Use
`Stop Devbar` to close the Hub and return to the normal entry.

`LODY_DEVBAR=true` remains an automation override for smoke tests that need Devbar
active before the first renderer loads:

```bash
LODY_DEVBAR=true pnpm start:local
LODY_DEVBAR=true pnpm --dir apps/electron preview:local
```

The override does not select a deployment; the public build remains local-only.
Product users do not need an environment variable or a separate artifact.

The right side shows renderer animation-callback FPS, Long Task duration for the
latest interval, session-window CLS,
aggregate Electron RSS/CPU, current renderer `Heap xxxM`, and GPU-process CPU/RSS
in one `GPU xx% xxxM` field
(M = MiB, explained on hover). GPU CPU is **not** hardware
utilization, and GPU RSS is **not** VRAM. RSS sums resident working sets (shared
pages may be counted more than once); CLI/agent descendants outside Electron's
metrics are excluded. Missing/warming-up measurements show `—`. Sampling pauses
while the window is hidden. Values stay in memory and are never uploaded.
Heap uses Chromium's JS heap estimate for the current renderer, not other
worker/renderer heaps or total app memory. A Devbar opened after app launch prefixes
the bucketed estimate with `~`; the automation override enables precise Chromium
memory readings before app readiness. Unavailable readings display `Heap —`.

Select `DEVBAR` to activate Main Thread in Devframe's official floating Hub UI.
The same Hub is available from its loopback URL as a standalone viewer. It also
includes the Devframe Inspector and Accessibility Inspector. The performance view
shows live metric cards, a bounded recent Long Task list, and collapsible metric
and blocking summaries. A Lody-owned `custom-render` module mounts the
stock view and appends live canvas line charts inside the same Main thread
dock, covering the time-series surface the official JSON-render catalog has no
primitive for. Chromium reports the blocking interval but not a
JavaScript stack, so exact function attribution still needs a CPU profile. The
installation-profile deep link `<protocol>://devbar?view=main-thread` opens the same
view (`lody://...` in the public build).

While enabled, Desktop starts a loopback-only Devframe Hub on the first free port
from 9765 through 9785. It serves the official viewer and dock, live RPC streams,
and shared state. The Devbar renderer and embedded dock authenticate to the Hub's
RPC transport with a per-process token delivered over IPC; Hub pages on the
loopback origin and non-browser callers without an Origin header stay inside the
boundary, while opaque origins such as `null` cannot call RPC methods without it.
The running Hub always includes the aggregate HTTP MCP
endpoint and Terminals panel: enabling Devbar is the single consent step. Coding
agents can then read the performance snapshot and Inspector resources, and
Terminals can start local subprocesses. Arbitrary
command requests are disabled, but the interactive shell remains a privileged
process-control capability. Stopping Devbar removes both capabilities. See the
[current behavior and security boundary](../../specs/desktop-devbar.md#devframe-hub).

While Devbar runs, configure a coding-agent host once with
the stdio command `apps/electron/node_modules/.bin/devframe connect`. The connector
discovers the runtime-selected port and connects as a local non-browser caller,
which the Hub trusts without an Origin header. In Lody, review and
select the resulting MCP catalog entry in trusted UI/CLI before starting a later
agent session.

### Loro WASM memory

The renderer and its background session sync worker each configure their own
Loro WASM instance. Each starts reclaiming memory at 200 MiB of live allocations
and targets 160 MiB. Loro applies its 512 MiB hard budget to live allocations and
linear memory at its admission checks. WASM pages stay allocated until their
instance exits.

### Build

Every build command below uses the local OSS renderer, embeds the local-only
CLI, and has no update publishing target or notarization identity.

```bash
# For Windows
$ pnpm build:win

# For macOS
$ pnpm build:mac

# For Linux
$ pnpm build:linux
```

## Runtime dependency packaging

Electron Builder collects the production dependency graph from this app's manifest
for both desktop compositions. Renderer-only `@tanstack/react-router` and `jotai`
are development dependencies because Vite ships their code in renderer assets.
Keep Devframe resource loaders, native addons, and their runtime dependencies in
production dependencies; Cloud composition also consumes this manifest.

Both builder configs exclude dependency type declarations, the Convex CLI and
its source tree, and the Windows Nightly installer icon from runtime files.
The main process keeps its own unpacked SQLite package. Each platform selects
its binding by target architecture before ASAR creation, independently of CLI
staging. Electron's Linux targets use glibc.

Run `node apps/electron/scripts/verify-runtime-dependencies.mjs` from the repository
root to check the installed production graph using Electron Builder's traversal
collector. This checks dependency selection, including transitive dependencies;
full packaging and native afterPack probes remain required release validation.
