# Electron contributor guidelines

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root rules apply. For `src/**`, read module, IPC and window contracts in
[`src/AGENTS.md`](src/AGENTS.md).

## Build composition

- Default desktop composition is local-only, ignoring deployment values and telemetry.
  Cloud builds require explicit endpoints and never discover env files. Only `build:e2e` supplies loopback defaults.
  Only unpackaged cloud main may select self-host origins and CA trust. See [E2E](README.md#self-hosted-cloud-e2e).
- Resolve Streams WebSocket once in the Cloud build. Main must pass the resolved
  value to the bundled daemon even when disabled, overriding the login shell.
- The build-time `mainPlatformKind` is the source of truth for data directories,
  sockets, run/lock files, host leases, and workspace catalogs. Pass it explicitly;
  never infer it from an inherited `LODY_PLATFORM` value.
- The Vite toolchain mode is named `oss`, while the injected product platform remains
  `VITE_LODY_PLATFORM=local`. `electron.vite.config.ts` owns platform selection; local mode clears caller
  `VITE_*` values before injecting audited local constants.
- Run desktop development from the repository root with `pnpm start:local`. It must
  rebuild the embedded CLI and local renderer before launching the bundled CLI; do
  not reuse production/cloud artifacts.
- Cloud desktop dev must likewise build and sync the CLI before
  `electron-vite dev`; direct `apps/cli/dist` lookup is only a missing-staging
  fallback and must not let stale `resources/cli` shadow fresh builds.
- Turning off **Run local agent** is an explicit cloud control-only mode: do not
  probe an embedded or externally started CLI, and keep the local Loro data-plane
  relay disconnected until the setting is enabled again.
- `localPlatform.getSnapshot` atomically supplies the persistent `local:*` user and
  the single `lw_*` workspace from the CLI catalog. Do not split this into independent
  fallbacks. A missing catalog means provisioning; malformed identities or multiple
  active workspaces are errors.
- OSS local mode must not create a PostHog client, write an analytics install id, or
  upload source maps, even when unrelated analytics variables exist in the shell.
- Use `pnpm --dir apps/electron preview:local` only when a smoke/E2E harness has
  already prepared and validated the OSS build artifacts. That low-level command must
  remain `--skipBuild --mode oss`.

## Build toolchain and window identity

- Electron 44 desktop builds require macOS 13 or newer.

- `desktop-bootstrap` must be the first main import: Nightly chooses its data
  directory before auth stores open. `desktop-channel` changes desktop identity,
  never the shared CLI namespace, data root, or Host endpoint.

- electron-vite must list the pinned Electron major: an unknown major silently
  targets Node 16 (main/preload) and Chrome 108 (renderer). Upgrade together and
  verify electron-vite's `dist` target table.
- Electron 42+ does not download its binary during install. `scripts/postinstall.mjs`
  runs the package's idempotent `install.js`; dev, preview and E2E need its `path.txt`.
- Electron's Chromium supports native top-level await. Keep renderer and module
  worker builds on native TLA; do not add `vite-plugin-top-level-await` or an
  equivalent full-bundle AST compatibility rewrite. Reprocessing Rollup's complete
  output graph materially increases production renderer peak memory.
- Linux window identity is one contract: the composition's packaged `desktopName`,
  electron-builder's `syncDesktopName`, the pre-ready `app.setDesktopName` value,
  and the AppImage runtime desktop entry must all resolve to the same desktop-file
  basename. KDE uses that identity to associate Wayland/X11 windows with the
  installed icon.

## Embedded CLI and native dependencies

- Main-process E2EE also uses `better-sqlite3`. Declare it in this app's runtime
  dependencies, externalize it in every main composition, and unpack its JS and
  only the packaging target's prebuild. Keep build sources out of the app and
  never rely on the embedded CLI's separate dependency tree.
- Both desktop compositions build `src/main/native-storage-smoke.mts` alongside
  `application.ts`. afterPack runs it through packaged Electron on matching hosts,
  checking E2EE SQLite reopen and synthetic encrypted Node custody. Keep separate
  from CLI binding probes; it does not prove OS-keychain acceptance.

- The embedded CLI runs built JavaScript, never source-loader/Jiti. Development
  and packaged builds share the output layout.
- `@loro-dev/roost-node`, `better-sqlite3`, `@lydell/node-pty`, and Node-only `loro-crdt` remain external and must be
  staged under `resources/cli/node_modules` by `scripts/sync-cli-dist.mjs` and
  `scripts/cli-native-deps.mjs`.
  Roost's client, Worker, and binding retain relative paths; stage only the target prebuild,
  from the main package or its exact-version optional platform package.
- `@sorbetai/acp` is bundled via esbuild in `scripts/cli-native-deps.mjs` (optional Pi
  extension peers `typescript`, `@earendil-works/pi-coding-agent`, and
  `@earendil-works/pi-tui` excluded) with CJS dynamic-import ESM interop, single-instance
  `pi-ai`/`openai`/`undici` guards, only minified `effect` (`dist/` without `http-api/`),
  `@anthropic-ai/sandbox-runtime` (bundled JS plus target-only `vendor/`),
  `@silvia-odwyer/photon-node`, `win32`-only `koffi` plus target `@koromix/koffi-win32-<arch>`,
  and target `@sorbetai/acp-<platform>-<arch>` kept external,
  and `installSorbetTargetBinaries` swaps target binaries across `--arm64 --x64` passes
  while stripping `koffi` on non-Windows targets.
- Linux packages ship a stripped Rust `lody` (unstripped it is about 340 MiB of mostly DWARF):
  `stageRustCliBinaryForTarget` strips the packed copy only, never the stage directory.
  A missing or failing `strip` warns and never blocks a release; the `--version` smoke test
  stays fatal.
- Nightly and Canary macOS and Linux packages carry the Rust `lody-app-server` and
  single-copy `lody-next-wasm` for Lody Next. `scripts/app-server-packaging.mjs` builds
  `lody-app-server` with `--features connected,embedded-js,desktop-next`, strips and stages
  it beside `lody`; macOS signs it like `lody`. Missing `lody-app-server` or `lody-next-wasm`
  (or duplicate base64-inlined Wasm) fails Nightly/Canary packaging in beforePack/afterPack.
  Local-only `next-test` ([Lody Next Test](README.md#lody-next-test-isolated-packaging))
  isolates identity, Keychain, directories, locks, protocols, and updater, failing closed.
  Every other package, including Stable, Staging, Local, and Windows, must contain no
  `lody-app-server`, and afterPack fails when one does. Main never writes resolved cutover
  flags into its own `process.env`, which `app.relaunch()` inherits; only the embedded
  CLI's launch env carries them. The hidden "native engine" row is a different, TypeScript-side switch.
- `@lydell/node-pty` and `better-sqlite3 >= 13.0.2` use N-API prebuilds. Stage the
  target platform/arch; never run `install-app-deps` or rebuild these by Electron ABI.
- Every embedded-CLI descendant launched through `process.execPath` must inherit
  `ELECTRON_RUN_AS_NODE` when it exists. On packaged macOS, omitting it launches a
  second GUI app instead of Node.
- Those descendants load runtime-installed native addons that carry no Team ID, so
  macOS nested binaries keep `disable-library-validation` in
  `build/entitlements.mac.inherit.plist`. Removing it makes every such `dlopen` fail
  and the host reports only `ACP connection closed`. Top-level app entitlements stay
  strict.
- Electron Builder ignores nested staged `node_modules`. `eb-after-pack.mjs` must copy
  them into `app.asar.unpacked`, assert the DeepSeek adapter plus all four pinned
  presets, verify packaged CLI `package.json` and `--version` against Nightly
  `lodyBuild.version`, then probe CLI `--help`, node-pty loading, and a real in-memory
  SQLite database before signing.
- Keep `better-sqlite3 >= 13.0.2`, Node-API 10, and the CLI first-import guard aligned.
  [Node security floors and Electron backport limits](../../.agents/notes/implemented/bug-fix/2026-10-22-node-security-runtime-floor.md)
  are separate. Linux armv7 is unsupported.
- When upgrading `@lydell/node-pty`, audit package layout and Windows ConPTY binding
  names. Apply the staged asar-path repair after downloading target artifacts; a pnpm
  patch cannot cover cross-architecture packages fetched during packaging.
- `electronLanguages` must include underscore names used by macOS resources and
  hyphenated names used by Chromium `.pak` files. The after-pack assertion for
  `locales/en-US.pak` is a release gate.

## Release packaging and auto-update

- Always package via `scripts/package-electron.mjs` (`pnpm run package -- <args>`),
  never `electron-builder` directly. It injects release version via `extraMetadata`
  (`package.json` is only fallback) and forces `--publish never` unless opted in.
- Windows/Linux electron-updater still uses the `publish` block: Vite strips every
  `VITE_*` value, so `AppUpdaterService` falls back to packaged `app-update.yml` and
  `latest*.yml`. Tag contract is `v${version}`.
- macOS uses Sparkle (`electron-sparkle-updater`): `SUFeedURL` + `SUPublicEDKey` in
  Info.plist, `package-electron.mjs` rebuilds the native addon, afterPack injects
  `SPARKLE_ED_PUBLIC_KEY` before signing. Tag releases contain changelogs only;
  they do not build installers or generate Sparkle feeds/deltas.
- Before changing updater runtime code, read the auto-update rules in
  [`src/main/services/AGENTS.md`](src/main/services/AGENTS.md#auto-update).
- Artifact names must stay space-free. GitHub Releases rewrites spaces to periods,
  which desynchronizes `latest*.yml` and Sparkle enclosures. Do not use
  `${productName}` in `artifactName`.
- macOS packages and daemons are Apple silicon only. Never write the frozen
  `x64/appcast.xml` feed or offer arm64 through it ([decision](../../.agents/notes/implemented/process/2026-12-30-macos-intel-retirement.md)).
- macOS releases must be signed and notarized. `generate_appcast` refuses archives
  that fail `codesign --verify --deep --strict`, and Gatekeeper needs a notarized
  first-install DMG. Windows and Linux do not have this constraint.
- `snap` stays in the target list for local builds and needs snapcraft on the machine.

## Verification

- [LODY_NEXT=1](../cli-rs/README.md#t1-local-desktop) requires isolated data and profile directories and a matching local app server. Never fall back to a legacy writer.

- Claimed warm windows stay hidden until matching content readiness. Main owns the
  recovery deadline; do not cover a visible window with a blank surface. Restore
  background throttling after preparation and replenish the spare after show.

- Cloud browser login is owned by main: PKCE attempts, callback exchange and replay
  handling must not depend on a renderer. Organization failures never roll back
  authentication. Windows subscribe then read revisioned snapshots. Contract:
  [desktop browser login](../../specs/desktop-browser-login.md).

- Run the repository checks after source changes. Packaging/native-dependency changes
  also require the Electron packaging probes for every affected target architecture.
- Do not replace deterministic probes with launch sleeps or retry-only tests.
