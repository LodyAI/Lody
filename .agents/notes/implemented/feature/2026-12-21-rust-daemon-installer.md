# The Rust daemon installs through the existing installer, nightly only

Status: implemented
Translation: current

[中文](2026-12-21-rust-daemon-installer.zh.md)

## Abstract

Internal testers could not put the Rust `lody` daemon on a remote machine, including one
paired to an encrypted workspace, without building it themselves. `install.sh --runtime rust`
now installs the single-file binary from a separate nightly-only release stream and starts it,
and `lody pair --offer <token> --start` pairs and starts the daemon in one command. Two choices
carry the risk: `--start` starts the daemon before the workspace key has arrived, and the build
embeds the cloud endpoints because a standalone install has no deployment environment. Neither
the Windows installer, autostart, nor any PATH change is part of this stream.

## Decision

- **Installer.** `--runtime node|rust` extends the one-line installer; the default is unchanged.
  Rust reads `/api/install/daemon/<channel>/<platform>?runtime=rust` (distribution
  `lody-rs-daemon`, file `lody.gz`), verifies archive and content with the same SHA-256 and size
  checks, runs `lody --version` on the staged file, and moves it atomically to
  `${LODY_DATA_DIR:-$HOME/.lody}/rust/bin/lody`. It touches no PATH, shell profile, service or
  Node daemon file, so `--uninstall`, `--replace` and `--no-modify-path` are rejected. A reboot
  needs `<binary> daemon start`, because nothing autostarts it. Rerunning the installer first runs
  `daemon stop` with the previous binary, once the new one is verified and before it replaces the old:
  a running daemon would otherwise keep its old code and hold the storage lease, and `daemon start`
  would find it and do nothing. `daemon stop` succeeds when nothing runs, and also when a crash or
  power loss left only a stale `run/daemon.json`: the recorded process is gone and none of the
  locks a running daemon holds is held, so it removes the record. A live process, a held lock or
  a lock it cannot probe keeps the record, and a daemon that does not stop fails the install with
  the installed binary untouched. `--no-start` stops nothing.
- **`pair --start`.** The library path rejects the flag; only the `lody` binary honors it, after
  dropping the one-shot runtime that holds the storage lease the daemon needs. It starts the
  daemon even when the receipt says the key is not installed: the approved machine record
  already exists, and the daemon's periodic encrypted-workspace sync is what receives the key
  when a desktop delivers it, so a stopped daemon could never become ready. If pairing succeeds
  but the daemon does not start, the receipt is still printed (`daemonStarted: false` in JSON),
  the error goes to stderr and the exit code is non-zero.
- **Cloud composition at build time.** The binary chooses local or cloud at run time from
  `LODY_PLATFORM` and the auth and server URLs. `lody-env` therefore accepts
  `LODY_BUILD_PLATFORM`, `LODY_BUILD_AUTH_URL`, `LODY_BUILD_AUTH_SITE_URL` and
  `LODY_BUILD_SERVER_URL` as compile-time defaults that apply only to variables the environment
  leaves unset. Ordinary and Electron builds do not set them. `rust-daemon-release.mjs` sets
  them from the same repository variables the SEA build uses.
- **Release stream.** `rust-daemon-release.mjs build` compiles without any signing credential in
  reach; `package` signs and notarizes on macOS with the helpers shared from `sea-signing.mjs`,
  checks the glibc floor on Linux, and freezes the strict manifest. `sea-publish.mjs --runtime rust`
  publishes it through the same immutable upload and conditional pointer move.
  `publish-daemon-rs.yml` is called by the nightly pipeline, nothing waits for it, and all its
  jobs set `continue-on-error`, so it cannot hold back or fail the release. It has no manual
  dispatch: the channel pointer only moves forward, so a mistyped version would park it ahead of
  every real nightly. The loro-dev git token is written to git config only inside the step that
  fetches the Rust dependencies, so later build scripts cannot read it.
- **Credentialed commands only.** The Developer-mode switch changes an install command only
  when it carries `--auth` or an encrypted-workspace offer. The Rust daemon never signs in
  interactively (`daemon start` without a credential runs with no cloud connection), so the
  first-run onboarding command, which promises a sign-in link, and the reinstall command for
  existing machines stay on the standard daemon.

## Alternatives

- **A separate installer script or channel.** The owner chose to extend the existing installer.
- **Refusing `--start` until the key is installed.** Rejected: the key can only arrive through
  the running daemon.
- **Passing the cloud endpoints through the installer environment.** Not chosen: a restart after
  a reboot would need them again, and the installer does not know them.

## Consequences

- The manifest version is the nightly version; the binary still reports the Cargo package
  version. `lody pair` still fails with a storage-lease conflict while a Rust daemon already
  runs on the same data directory.
- Known limitation: the baked cloud endpoints apply wherever the environment leaves the variables
  unset, including on a machine that also saved a self-host server with `lody login --server`.
  Testers of this stream use the hosted cloud, so that combination is not handled or exercised.
- Verification limits: the real release workflow, macOS signing and notarization, the
  PowerShell script, and a paired-workspace run against a live backend were not exercised before
  merge.
