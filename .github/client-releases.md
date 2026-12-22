# Public cloud client release migration

This is Track C of the client migration. These workflows are disabled until the
Repository Variable `CLIENT_RELEASES_ENABLED` is exactly `true`. Keep this PR in
draft until the dependencies below are integrated and the owner completes cutover.
It does not change the local-only default build, private web deployment, or legacy
cross-repository publishers.

`MOBILE_IOS_RELEASE_ENABLED=true` and `MOBILE_ANDROID_PLAY_RELEASE_ENABLED=true`
belong in Repository Variables: the stable iOS and Google Play jobs check them
before entering `cloud-production`, so an Environment-only value cannot enable
those jobs. Google Play publishing uses GitHub OIDC Workload Identity Federation
(`GCP_PLAY_WORKLOAD_IDENTITY_PROVIDER`, `GCP_PLAY_SERVICE_ACCOUNT`, and
`GOOGLE_PLAY_TRACK` in `cloud-production`) to upload the frozen production AAB
artifact produced by `build-mobile-android` without long-lived service account
keys.

## Entry points and order

```mermaid
flowchart TD
  N[Schedule or main dispatch] --> C[Freeze public SHA and same-run candidate]
  C --> V[Validate public composition]
  V --> P[Recover metadata and reserve R2 Nightly version]
  P --> D[Six native SEA targets]
  P --> CDesktop[Linux x64 compiles shared desktop bundles]
  CDesktop --> E[Native Electron builds and signing]
  P --> A[Android build]
  D --> G[Check both installer scripts and six exact-version manifests]
  G --> NP[CLI npm nightly]
  G --> EP[Electron immutable assets then update feeds]
  E --> EP
  G --> AP[Android immutable APK then its manifest]
  A --> AP
  P --> IB[iOS archive and export]
  IB --> I[iOS TestFlight]
  G --> I
  NP --> T[Tag the frozen source after every publisher succeeds]
  EP --> T
  AP --> T
  I --> T
```

`nightly-cloud.yml` runs at 02:00 UTC. Scheduled runs skip when the latest
`nightly-*` version tag already points to the admitted main SHA; manual main runs
may try the same source again. When main changes workflow files during a run,
Actions' token cannot create the tag; the published run then ends with a warning
instead of a failure, because the changed main is a new candidate anyway. Candidate timestamps come from the original Actions
run creation time. A retry requires its original immutable candidate artifact.
`_nightly-version.json`, immutable build artifacts, installer checks, and the feed
transaction journal retain the existing recovery behavior.

`release-clients.yml` uses linked Release Please components on `release` (stable)
and `main` (`next`). It publishes only when Release Please created a release.
Both workflows validate with three parallel Ubuntu matrix lanes: `lint`,
`typecheck-desktop-cli`, and `typecheck-mobile`. The desktop lane retains the other
workspace packages' typechecks and ACP preparation; mobile runs on a separate
runner. Stable keeps the historical `validate-app-redirects` job id, now expanded
into those matrix jobs. Recovery requires complete, terminal validation results,
at least one failed lane, and untouched publishers. Private website redirect
validation stays with private deployment.

Both workflows run `release-e2e-gate.yml`. Its `harness` job resolves the private
self-host harness once and every gate job, the Tonbo machine and every rerun of the
run test with that commit. A Nightly dispatch with `mode=gate-only` runs validation
and the gate without publishing, under its own concurrency group; `harness_ref`
selects an unmerged private harness branch so fixture changes are tried before
they reach every channel; a publishing run rejects any `harness_ref` other than `main`.
The gate's mobile checks run on Ubuntu (`mobile-ios-check` runs `apps/mobile/ios`
`pnpm check`, `pnpm test`, and `pnpm bundle`; `mobile-android-check` runs
`apps/mobile/android/runtime` `npm test` and `./gradlew :app:testDebugUnitTest :app:lintDebug`),
avoiding `xcode-27` contention and software-GPU Android Emulator flakes while the
native iOS publisher validates Xcode archive/signing/linkage on `xcode-27`. The
authenticated self-host iOS smoke is not a release gate
([decision](../.agents/notes/implemented/testing/2026-12-02-ios-auth-smoke-out-of-release-gate.md)).
For `cloud-nightly`, the gate runs the self-host harness in `SELFHOST_MODE=cloud`
(lockfile, fast Convex E2EE contract check, and Cloud Electron journeys) instead
of the full 20-shard chaos/scale E2EE matrix; `cloud-staging` and `cloud-production`
retain the full `SELFHOST_MODE=all` matrix.
`release-runner-retry.yml` reruns a failed run's jobs, at most to attempt 3, only
when every failed job either never reached a hosted runner and ran no step, or is a
publisher whose only failed step was waiting for that run's gate.

The five `publish-*.yml` entry points are independent, commit-pinned dispatches.
Production dispatches run from `release`, so the environment's release-only branch
policy still applies. They require the exact current tip/version and a failed
`release-clients.yml` push run for the selected component. Staging dispatches use
current `main` and a `next` version. Android derives its code from the original
source run timestamp. Stable iOS recovery checks App Store Connect before native
build and immediately before upload, admits only an untouched version, and uses
build 1. Nightly iOS resolves a fresh TestFlight build number for each attempt.

The main release workflow also supports a stricter recovery mode: Release Please
succeeded, public validation failed, and every publisher was skipped. It never
runs Release Please again and selects one client component plus its required SEA
publication/check. Other partial releases
use the component workflow or rerun failed jobs; ambiguous state fails closed.

New Nightly runs use the published Electron Stable version from
`STABLE_ELECTRON_VERSION_URL`. They increment its minor version, reset the patch
to zero and reserve a sequence starting at zero for that cycle. Retries reuse
the run’s reservation even if Stable advances.

## Native mobile releases (iOS and Android)

Nightly (`nightly-cloud.yml`), Stable/Next (`release-clients.yml`), and the manual
recovery workflows (`publish-ios.yml`, `publish-android.yml`) all build and publish
the pinned native mobile submodules (`apps/mobile/ios` and `apps/mobile/android`).

### Native iOS

Nightly calls `publish-ios-native.yml`; Stable (`release-clients.yml` and manual
recovery `publish-ios.yml`) builds the same pinned `apps/mobile/ios` submodule,
including its nested dependencies. Each workflow installs the native client's own
pnpm workspace and lockfile, generates runtime assets and the XcodeGen project,
then archives the `Lody` scheme for `ai.lody.mobile`.

The native publishers keep the reserved Nightly marketing version or Release Please
stable version, App Store Connect build-number lookup (or pinned build `1` with
untouched-version checks on manual/dispatch recovery), non-canceling iOS lock,
exact-source admission, and same-run SEA publication gate. They stamp the generated
app Info.plist and pass the version/build to every archived target, verify the
archived bundle IDs, versions, extensions, and `webcredentials:lody.ai` associated
domains via `.github/scripts/verify-ios-native-archive.sh`, verify exported
dynamic-library linkage, then upload the IPA to App Store Connect. Provisioning
profiles must cover all four native targets in both `cloud-nightly` and
`cloud-production`:

| Secret                                                 | Bundle ID                               |
| ------------------------------------------------------ | --------------------------------------- |
| `IOS_APP_PROVISIONING_PROFILE_BASE64`                  | `ai.lody.mobile`                        |
| `IOS_SHARE_PROVISIONING_PROFILE_BASE64`                | `ai.lody.mobile.share`                  |
| `IOS_NOTIFICATION_SERVICE_PROVISIONING_PROFILE_BASE64` | `ai.lody.mobile.notification-service`   |
| `IOS_LIVE_ACTIVITY_WIDGET_PROVISIONING_PROFILE_BASE64` | `ai.lody.mobile.LodyLiveActivityWidget` |

The share and notification-service profiles are native-specific; the Capacitor
notification profile (`IOS_EXTENSION_PROVISIONING_PROFILE_BASE64`) cannot sign the
native notification bundle. Configure `IOS_SHARE_PROVISIONING_PROFILE_BASE64` and
`IOS_NOTIFICATION_SERVICE_PROVISIONING_PROFILE_BASE64` in both `cloud-nightly` and
`cloud-production` before running. `LODY_AUTH_URL`, `LODY_AUTH_SITE_URL` and
`LODY_SERVER_URL` (or `SERVER_URL`) supply the native `CONVEX_URL`,
`CONVEX_SITE_URL` and `CF_WORKER_URL` HTTPS origins. `VITE_ONESIGNAL_APP_ID` (or
`ONESIGNAL_APP_ID`) supplies `LODY_ONESIGNAL_APP_ID`, and PostHog variables supply
`POSTHOG_HOST` / `POSTHOG_KEY`. These public values apply identically to the
generated Swift configuration and bundled cloud runtime. The runner needs Xcode 27.1,
Metal Toolchain, CMake and XcodeGen; preparation uses the pinned native client's
Metal setup script and installs missing build tools.

### Native Android

Nightly (`nightly-cloud.yml`), Stable/Next (`release-clients.yml`), and manual
recovery (`publish-android.yml`) build `apps/mobile/android` (`ai.lody.android`)
directly with its own `runtime/package-lock.json` (`npm ci`) and Gradle wrapper
(Java 21, Android SDK `platform-tools`). `.github/scripts/android-native-firebase-props.mjs`
validates `PUSH_ANDROID_GOOGLE_SERVICES_JSON` (rejecting service-account keys and
non-matching packages) and exports the four public Firebase client properties plus
`LODY_ONESIGNAL_APP_ID` via `ORG_GRADLE_PROJECT_*`. Gradle reads
`-PmobileVersionName`, `-PmobileVersionCode`, and the four `ANDROID_KEYSTORE_*` /
`ANDROID_KEY_*` signing environment variables to build signed `:app:assembleRelease`
(`app-release.apk`) and, on production, `:app:bundleRelease` (`app-release.aab`).
Every publisher verifies the APK signature (`apksigner verify`), manifest identity
(`ai.lody.android`, version name, version code via `apkanalyzer`), and production
AAB signature (`jarsigner -verify`) before uploading to R2 or Google Play.

Nightly alone also packages the Rust UniFFI SDK pinned by
`apps/mobile/android/rust-uniffi.lock.json`, for `arm64-v8a` only.
`.github/scripts/android-rust-sdk.mjs stage` downloads the public release asset,
checks its size and SHA-256, extracts that one library plus the Kotlin bindings
outside the checkout and exports `LODY_RELEASE_RUST_SDK` for
`-Plody.releaseRustSdk`; `verify-apk` then requires exactly
`lib/arm64-v8a/liblody_mobile_uniffi.so` and the UniFFI classes in the APK before
staging. Any failure stops the Nightly Android build instead of publishing an APK
without Rust. Stable/Next and manual recovery do not package the SDK yet. See the
[decision note](../.agents/notes/implemented/process/2026-12-21-android-nightly-rust-sdk.md).

## Build duration and memory

Native mobile builds install only each native client's own lockfile (`apps/mobile/ios/pnpm-lock.yaml`
or `apps/mobile/android/runtime/package-lock.json`) rather than the root pnpm workspace
or Capacitor web bundle. Android caches Gradle using `apps/mobile/android/**/*.gradle*`,
`apps/mobile/android/gradle/libs.versions.toml`, and `apps/mobile/android/gradle/wrapper/gradle-wrapper.properties`.

Native Nightly iOS waits for `verify-daemon-installation` and `build-macos`
(proceeding even if `build-macos` fails) so it does not compete with SEA, Rust
daemon, or desktop macOS builds for macOS runner slots. Native Stable iOS waits
for `verify-daemon-installation` and `build-electron` (proceeding even if
`build-electron` is skipped or fails) for the same reason. Immediately before
uploading, `wait-release-gate.mjs` verifies (and on Nightly waits up to 60
minutes for) the current run's exact-source `verify-daemon-installation` job to
succeed, failing fast if an upstream gate fails. Failure, cancellation, skip,
ambiguous/wrong-source evidence or timeout prevents upload. Manual iOS checks
the exact version's public installer at that same upload boundary. Keep the
existing iOS lock across build and upload so concurrent builds cannot reuse an
unresolved App Store train/build number. Stable recovery rechecks App Store
admission after the wait, immediately before upload.

Nightly's `compile-desktop` job runs after version reservation and compiles
Electron `out/` and CLI `dist/` once on Linux x64. Windows and Linux desktop
builds (`build`) start immediately after `compile-desktop`; macOS desktop builds
(`build-macos`) are staggered after `publish-daemon-rs` (which itself waits for
`publish-daemon`) so at most two macOS jobs request hosted macOS runners at any
time. Linux x64 and the split `mac-arm64` and `mac-x64` runners verify and
restore `compile-desktop`'s immutable same-run archive, install only the
`{./apps/electron}...` and `{./apps/cli}...` dependency closure with
`LODY_SKIP_ELECTRON_POSTINSTALL=1`, then stage the CLI native packages with
`sync:cli` on the target runner. Windows and Linux arm64 compile on their own
runners. Both `build`/`build-macos` and `build-electron` packaging jobs set
`LODY_SKIP_ELECTRON_POSTINSTALL=1` and pass `LODY_PASSKEY_ARCHES` matching their
target architecture so unused Electron binaries and universal Passkey addons are
not built twice; Nightly macOS jobs run `package:nightly:mac:arm64` /
`package:nightly:mac:x64`, generate `lzfse` Sparkle deltas in parallel with
`format: ULFO` DMGs, upload uncompressed CI artifacts (`compression-level: 0`),
and `nightly-release.mjs publish` merges the verified split `nightly-mac.yml`
manifests before committing feeds.

Nightly macOS and Linux desktop jobs also package `lody-app-server`
(`--features connected`, stripped) with `apps/electron/scripts/app-server-packaging.mjs`
so the Lody Rust Engine switch works; `beforePack` copies it beside `lody`, and Stable,
Next and Windows builds neither build nor package it. To avoid compiling `apps/cli-rs`
twice on macOS, `publish-daemon-rs.yml` compiles and uploads the stripped
`lody-app-server` artifact (`nightly-app-server-<run_id>-<platform>`) from its warm
Cargo workspace (before signing secrets are in scope), and `build-macos` downloads and
stages that artifact instead of running Cargo again, falling back to a local
`continue-on-error` build only if the prebuilt artifact is absent. The build must never
block a Nightly release: its steps continue on error, a platform whose build failed ships
without the binary (the settings switch then stays hidden) and the run shows a
`::warning::`; a candidate commit that predates the script is packaged without it the
same way. The script stages the binary only after the build, glibc check and strip
all succeed. The build has no Rust cache, because Actions caches are readable by pull-request runs
and the loro-dev git dependencies are private. The loro-dev token is written to git
config only in the `cargo fetch --locked` step; the build then runs offline.

The Nightly desktop jobs use a 6144 MiB Node heap.
`.github/scripts/observe-macos-build.sh` reports memory and swap snapshots and
`/usr/bin/time -l` peak RSS around the macOS packaging command.

Nightly desktop publication installs only the Electron dependency closure with
lifecycle scripts disabled, rather than installing every workspace project. All
R2 publishers use `.github/scripts/setup-aws-cli.sh`: reuse a runner's existing
CLI, otherwise install AWS CLI v2 from its official HTTPS distribution for the
runner's operating system/architecture, before injecting any upload credentials.

The supplied duration savings are the migration owner's prior measurements;
these workflow changes have not yet been benchmarked on public release runners.

## Track A and Track B integration contract

No `apps/`, `packages/`, workspace manifest, or Sparkle action files change here.
Before enabling, verify these dependencies against the merged A/B heads:

- Track A provides `apps/mobile-capacitor`, named `@lody/mobile-capacitor`, with the existing
  `ci:sync:android:nightly`, Android stable sync, and iOS sync scripts. It keeps the
  Android output filename, app identity, provisioning targets and iOS project
  structure used by the former private client.
- Track B provides `apps/cli/{sea-release,sea-publish,sea-retry,nightly-npm,
check-installer,install-native-acceptance}.mjs`, `prepare:publish`, and
  `apps/cli/.publish/lody`. Its package selector is `lody` and cloud mode is explicit
  `LODY_PLATFORM=cloud`. Installer and SEA paths resolve this public root.
- Track B provides `apps/electron/{nightly-candidate,nightly-release,nightly-mobile,
nightly-artifacts,release-profile,sparkle-signing}.mjs`, plus the related imports.
  All filesystem paths must resolve the public root, not `lody-oss/` or former
  cloud directories. Electron has `build`, `build:mac:release`,
  `build:mac:staging`, `build:win`, `build:linux`, `build:linux:arm64`, and
  `package:nightly:{mac,mac:arm64,mac:x64,win,linux,linux-arm64}`. Builds honor `LODY_PLATFORM=cloud`
  and `VITE_LODY_PLATFORM=cloud`; local defaults remain local.
- The candidate format remains schema 1 for reservation/feed compatibility. The
  legacy `privateSha` and `ossSha` fields both contain the single public commit.
  Track B's candidate validation/export and publication ancestry checks must accept
  `LodyAI/Lody` sources without querying private history. The transition from an
  existing private candidate must compare its recorded OSS ancestry and preserve
  build/version monotonicity; comparing an old private SHA with a new public SHA
  cannot work. This is a required Track B integration change, not established by
  copying the old helper unchanged.
- Track B migrates `.github/actions/generate-sparkle-appcast` and updates its
  internal package/script paths. Nightly supplies both generated display and native
  versions. Both signed ZIPs are verified before generating separate arm64/x64 feeds.
- `.github/scripts/resolve-ios-app-store-build-number.mjs` is copied here as an
  additional workflow dependency; it previously lived under private `scripts/`.

Stable manifest versions are seeded from the private client packages (`0.113.1`),
which are ahead of its stable manifest (`0.112.0`). The prerelease manifest uses
the same `0.113.1` baseline, so Next cannot restart from an older release cycle.
Reconcile both manifests and all three
packages against the final private shipped state immediately before cutover.

## Owner configuration and cutover

Configure `CLIENT_RELEASES_ENABLED` and `NIGHTLY_ENABLED` under **Settings →
Secrets and variables → Actions → Variables** as **Repository Variables**. Their
admission checks run in job-level `if:` expressions before an environment is
available; Environment Variables cannot supply these switches. Set both to the
literal string `true` only at the corresponding cutover step below.

All client workflows pin Node `22.23.4` for desktop/mobile native extension
compatibility. Only `publish-daemon-sea.yml` pins Node `26.13.0` for SEA packaging.

`publish-daemon-rs.yml` is the experimental Rust daemon publisher, nightly only. Nightly calls
it after `publish-daemon` (to keep macOS runner concurrency bounded) with the same admitted SHA
and version, using the `cloud-nightly` environment and R2 credentials of `publish-daemon-sea.yml`.
All its jobs set `continue-on-error`, and `build-macos` proceeds even if it fails or skips, so
it can never block or fail a Nightly release. It also builds and uploads the stripped
`lody-app-server` artifact per platform for `build-macos` to reuse. It has no manual dispatch,
because the channel pointer only moves forward. See
[the Rust daemon notes](../apps/cli/SEA.md#experimental-rust-daemon).

Create `cloud-staging` and `cloud-nightly` restricted to `main`, and
`cloud-production` restricted to `release` with required reviewers. Keep signing,
Apple, Android and R2 credentials in those environments. Production reviewers apply
to publishing jobs; Release Please's environment-free job uses only its scoped
GitHub token. Cloud origins, update URLs/prefixes, telemetry public keys, app IDs,
and other build-time public values are environment variables, not private secrets.
The migrated steps document their exact names at each consumer.

Configure npm trusted publishers for `LodyAI/Lody` and the calling workflow files:
`nightly-cloud.yml` / `cloud-nightly`, `release-clients.yml` /
`cloud-production` and `cloud-staging`, and `publish-cli-existing.yml` for the two
stable/staging environments. Allow OIDC publish and Nightly dist-tag recovery.
There is no `NPM_TOKEN` fallback.

Set an explicit nonnegative `NIGHTLY_BUILD_NUMBER_OFFSET` so the new workflow's
`run_number + offset` exceeds the latest private reservation's build number and
still fits 99,989,999. Preserve the R2 reservation and journal; do not reset either.
Confirm all requested hosted runner labels, including `xcode-27` with Xcode 27.1,
are available to this repository before enabling.

Disable private Nightly publishing and the public notification dispatch before
setting public `NIGHTLY_ENABLED=true`. Disable private stable publishing before
enabling public stable publication. Never run private and public publishers against
the same bucket/prefix/npm tag together. Finally set `CLIENT_RELEASES_ENABLED=true`.
Rollback disables public publishers before restoring private triggers. Legacy
workflow deletion and private-source cleanup happen after successful real cycles.

## Validation limits

Node tests cover admission, version chronology, recovery API state, immutable APK
writes, metadata rollback and tag idempotency. They do not establish native builds,
notarization, npm OIDC configuration, uploads or device installation.

The installed actionlint 1.7.12 predates GitHub's `concurrency.queue: max`. Validate
with `.github/actionlint.yaml` and ignore only the diagnostic
`^unexpected key "queue" for "concurrency" section`; all other diagnostics must be
resolved. GitHub documents the queue field in its
[workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#concurrency).
The explicit Xcode label is included in the linter configuration; that declaration
does not prove hosted capacity.
