# Agent runtimes download on first use

Status: implemented
Translation: current

[中文](2026-12-29-agent-runtime-download-on-first-use.zh.md)

## Abstract

Desktop onboarding downloaded the Kimi, Codex and Claude runtimes for every new user, about 266 MB on macOS arm64, whichever Agents they used. Adding an Agent and the automatic capability refresh at app start downloaded missing runtimes too. A managed runtime now downloads only when a person first runs the Agent, or explicitly tests, refreshes, signs in to, or downloads it. The cost is that the first run waits for the download, and an Agent added before then is published without verification.

## Decision

- Onboarding has no background download.
- Provider setup in both daemons publishes a managed Agent without probing it while its runtime is missing. A config bound to its own account still waits for sign-in, which is known without launching anything.
- `machine/acp-capabilities-refresh` without `force` fails instead of downloading. `force` already meant that a person asked, so the rule lives in the daemon and covers every client, including older ones.
- Runtimes that are already installed keep updating in the background.

Pi needs one exception: `piPath` names the CLI behind Lody's downloaded adapter, so a Pi config with its own path still counts as needing a download.

## Alternatives

- **Prefetch only the Agents detected on this machine.** It avoids downloads for unused Agents, but a login file does not mean the user will run that Agent in Lody, and the product owner chose to wait for real use.
- **Download while adding, to verify before publishing.** This keeps the earlier guarantee that a published Agent works, but adding is not using.

## Consequences

A wrong key or missing sign-in for a newly added Agent appears at its first run rather than while adding it, unless the user presses Test. Until then its model list comes from the static catalog where one exists. Daemons from before this change still download during setup.

## Verification

`apps/cli/src/lib/provider-setup-manager.test.ts`, `apps/cli/tests/session-execution-service-turns-part-2.test.ts` and `apps/cli-rs/crates/runtime/src/managed_profile/tests.rs` pin the setup and refresh rules. A packaged desktop first run has not been exercised.
