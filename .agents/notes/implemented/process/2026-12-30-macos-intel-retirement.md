# macOS Intel retirement

Status: implemented
Translation: current

English | [中文](2026-12-30-macos-intel-retirement.zh.md)

## Abstract

Lody no longer builds or publishes anything for Intel Macs: desktop packages, the Node daemon and the Rust daemon ship for Apple silicon only. Publishers stop writing the Intel update objects but leave the published ones in place, so an installed Intel client stays on its last version and is never offered an arm64 build. The main limit is that those clients receive no message explaining that updates have ended.

## Decision

- Stable, next, Nightly and manual publishers have no `darwin-x64` target. `package-electron.mjs` refuses Intel and universal macOS targets, so a manual command cannot create one.
- `x64/appcast.xml`, `channels/darwin-x64/*.json` and versioned Intel files stay published and unchanged. The daemon release schema in `packages/shared/src/daemon-release.ts` still accepts `darwin-x64`, because existing manifests must stay readable.
- `nightly-publication.mjs` still accepts `x64/appcast.xml` in a transaction journal during recovery. A run interrupted under the previous publisher would otherwise block every later Nightly. New transactions never contain that key.
- `install.sh` refuses an Intel Mac before downloading and still allows `--uninstall`. A Rosetta shell on Apple silicon reports `x86_64`, so the installer checks `sysctl.proc_translated` and installs arm64 there.
- Settings identifies an installed Intel daemon by the `platformArch` it already returns from `machine/acp-binary-status`, and offers it no update. Installed Intel daemons cannot receive code that reports more, so the signal has to be one they already have.
- The download page still parses a Nightly manifest that lists the Intel DMG, but never links to it.

## Alternatives

- **Delete the Intel feed or point it at arm64.** Deletion turns every update check on an Intel client into an error. An arm64 entry would offer software that cannot run there.
- **Publish one final Intel build that announces the end of support.** This is the only way to notify installed desktop clients inside the app. The owner declined it.
- **Hide updates from every Mac without a known architecture, or add an architecture field to machine metadata.** The first blocks Apple silicon users on older daemons; the second never reaches the Intel daemons that need it.
- **Drop `darwin-x64` from the schemas as well.** It would make published manifests unreadable without removing any build.

## Consequences

- The legacy electron-updater feeds (`latest-mac.yml`, `nightly-mac.yml`) list arm64 only. electron-updater filters arm64 files out on an Intel Mac, so that fallback reports a missing update file and installs nothing.
- An older web or desktop client can still offer an Intel machine a daemon update. The request fails when the exact-version manifest is missing, before the running daemon is replaced.
- A Mac shows no update until it has answered the platform read, so an unreachable Mac shows none.
- The website must be deployed with the new manifest parser before the first Nightly without an Intel DMG; the earlier parser rejects such a manifest.
- The `lody` npm package is JavaScript and third-party managed runtimes keep their own platform lists; neither is a Lody build for Intel, and neither is covered here.

## Verification

`apps/electron/nightly-release.test.mjs` pins the frozen feed, journal recovery and target matrix; `apps/cli/install.test.mjs` pins the Intel refusal, uninstall and Rosetta cases; `site-docs/lib/nightly-downloads.test.ts` pins the manifest parser; `packages/components/tests/use-intel-mac-machines.test.tsx` and `machine-batch-update-dialog.test.tsx` pin the withheld updates. No release has run with this matrix, and behavior on a physical Intel Mac was not tested.
