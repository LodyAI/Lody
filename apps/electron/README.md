# Lody Electron

Lody desktop application built with Electron, React, and TypeScript.

The desktop pins Electron in `package.json` and requires macOS 13 or newer on Mac.
This runtime is compatible with the pinned DeepSeek Harness native loader;
see the [runtime compatibility decision](../../.agents/notes/implemented/bug-fix/2026-10-10-dsh-electron-runtime.md).

## Local Next experiment

Use the [Local Desktop runner](../cli-rs/README.md#local-desktop-desktop-next) for the isolated local conversation experiment. It builds the Rust app server and the Wasm SDK before selecting the Next renderer. Ordinary local and cloud builds keep their existing entry points.

- **Scope (partial, isolated local dir only)**: Covers local conversations, child sessions/relations, chunked attachments (explicit `Submit` only; never auto-offered on reopen), live option-based approvals including an inline approval card in active `waiting_permission` sessions (no polling, no separate `ask_user` prompt), targeted terminate (exact observed runtime/agent/turn snapshot), queue edit, Markdown rendering, edit-and-resend with verified attachments and message quotes, automation wait cancel, read-only Bots and role/prompt/schedule workflows (no recipe preview/install), safe local Git, machine/project default MCP preferences, owner-scoped workspace Git identity, project file suggestions with `@`, single-workspace `{ unread, waiting }` badge watch with child aggregation (fails closed, clears on disconnect), allowlisted diagnostics, and optional `desktop-next-host-v1` lifecycle controls ([app-server-host-control.ts](src/main/services/app-server-host-control.ts), [next-runtime-lifecycle.ts](src/main/services/next-runtime-lifecycle.ts)).
- **UI behaviors**: Window visibility ([window-visibility.ts](src/renderer/src/next/window-visibility.ts)) combines native `app.windowVisible` (unknown = hidden) with `document.visibilityState === 'visible'` and never grants authorization. Auto-read ([auto-read.ts](src/renderer/src/next/auto-read.ts)) requires visible, focused, idle, and tail-visible state with no open modals/popovers, errors, stale pages, or pending sends/edits (re-evaluating on capture-phase `toggle`/`close`); manual mark-unread suppresses it per window until the tail advances or is cleared. Sidebar rows expose inline actions and open-in-new-window controls alongside project/unread-only filtering and prev/next cursor paging ([SessionSidebar.tsx](src/renderer/src/next/SessionSidebar.tsx)); Organize accepts checked visible non-read-only rows frozen by ID (`<= 20`, [OrganizePanel.tsx](src/renderer/src/next/OrganizePanel.tsx)). The composer model picker ([ComposerModelPicker.tsx](src/renderer/src/next/ComposerModelPicker.tsx)) pages models/options with bounded cursor history, locks when disconnected/archived/busy/unready, and skips empty option strings. Local deep links ([next-session-target.ts](src/main/next-session-target.ts)) route through `app.nextSessionTarget` with `{ workspaceId: string | null, sessionId: string }` (`<= 128`-byte root `session` IDs only; rejects `session://`, `tab`, credentials, ports, fragments, `%`, empty `&` and extra params; `null` means omitted, never inferred); Next never emits raw `app.deepLink`, Next cloud ignores them, auth stays in main, and the renderer verifies workspace match and `Query::Session` before opening. Live text appends cross the Wasm boundary as validated suffixes; the dual-window pilot shares one local workspace with independent cursors and drafts.
- **Limits**: Initial sources differ and are not uniformly zero-scan: the Meta session catalog cold-builds with one full `session-*` scan and rebuilds on delta-log wrap only for non-cursor reads (`badge()`/`children_page(after=None)`/`page(seek=None)`), cold Roost tail opens stay read-only/`partial` without replay (non-tail paging advances in bounded steps; full repair stays test-only), and legacy Loro remains read-only (no writes), expanding truncated bodies and allowlisted thought/tool blocks on demand via host-pinned `(room_tx_id, idx)` hints (`> 512 KiB` rows fail closed with `next_loro_history_budget_exceeded`). In-session search is bounded (no full-history scan). `nextComposer` persists typed settings via revision CAS while unconfirmed submitted originals survive expiry for explicit lookup (no auto-retry). Storage suspend requires local mode, disabled Agent, no attached workspace and no observers (`runtime/resume` runs before `daemon/start` on reconnect); network hints sample `net.online` on bind/focus/wake; trim reacts to explicit OOM/eviction events (`trimmedBytes: 0`). Deep links, visibility and cached rows grant no access; external plugins/installation, `nextCloud`, and non-isolated profiles remain rejected.
- **Verify**: `bash apps/cli-rs/scripts/check-next-desktop.sh`, `LODY_APP_SERVER_BIN=/abs/path/to/lody-app-server tsx apps/cli-rs/parity-e2e/next-host-lifecycle.mts`, and `node apps/electron/scripts/run-tests.mjs`.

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
