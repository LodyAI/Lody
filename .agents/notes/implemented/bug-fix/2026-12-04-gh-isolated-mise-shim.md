# Keep version-manager shims out of isolated `gh` attempts

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/3799

[中文](2026-12-04-gh-isolated-mise-shim.zh.md)

## Abstract

The generated `gh` wrapper runs help, personal and App attempts with
`XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` pointed at a temporary
directory. When the `gh` on `PATH` was a mise shim, mise read the same variables,
auto-installed `gh` into that directory and, through an inherited
`MISE_SHIMS_DIR`, pruned every other shim from the user's real shim directory.
Isolated attempts now run the binary `mise which gh` reports in the user's own
environment and fail rather than run the shim. The XDG isolation itself stays.

## Decision

- When the resolved `gh` has a realpath basename of `mise`, the wrapper runs
  `mise which gh` once per invocation with the unmodified environment and cwd,
  so project-pinned versions still apply. Help, personal and App attempts run
  that absolute path under the isolated environment.
- If mise reports no executable, the attempt fails with `gh_shim_unresolved`.
  Running the shim under the isolated environment is never a fallback.
- Local-credential attempts keep the shim and the user's environment, so mise
  `[env]` keeps applying where no isolation exists.

## Alternatives

- **Isolate only `GH_CONFIG_DIR`.** Rejected: the empty data directory also
  keeps `gh` from loading local extensions from `$XDG_DATA_HOME/gh/extensions`
  while a managed token is injected. That is defense in depth: extension
  commands already resolve no managed credential.
- **Pin `MISE_DATA_DIR`, `MISE_CACHE_DIR`, `MISE_STATE_DIR` and
  `MISE_SHIMS_DIR` and set `MISE_AUTO_INSTALL=0`.** Rejected: the defaults are
  platform-specific (the macOS cache lives under `~/Library/Caches`), and mise
  would still apply its `[env]` inside the isolated attempt.
- **Run `mise reshim` afterwards.** Rejected: a reshim from the redirected
  environment is the operation that prunes the shims.
- **Resolve once when the wrapper is generated.** Rejected: the version depends
  on the caller's cwd and changes with `mise use`.

## Evidence and limits

Generated-wrapper tests cover the resolved binary for personal and help
attempts, the unchanged local path, and failure without a shim launch. The
original incident was observed on macOS with mise 2026.12.1, where
`detectAndAssociatePR` ran `gh pr list` through the personal path.

aqua also derives its root from `XDG_DATA_HOME` and is not handled. asdf and
Homebrew do not read these variables. Windows mise shims are not detected by
the basename check.
