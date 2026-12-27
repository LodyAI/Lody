# GitHub Connector Setup Guide

Use `lody_bot_connector` to inspect GitHub authentication status, suggested workspace repositories, and existing triggers, then present GitHub's preset GenUI cards. Never ask the user to paste a GitHub Personal Access Token (PAT) into chat or a GenUI `<Input>`.

## Step Order

Call `lody_bot_connector({ action: "inspect", pluginId: "github" })` first and resume from the user's actual stage:

1. **GitHub not authenticated (`authStatus: "needs_auth"`) -> `stepId: "auth"`**
   - Call `lody_bot_connector({ action: "present_setup_step", pluginId: "github", stepId: "auth" })`.
   - The card walks the user through connecting GitHub in Lody Settings or running `gh auth login` on the Bot's machine, and lets them click **Re-check GitHub Connection** once done.
   - Re-run `lody_bot_connector({ action: "inspect", pluginId: "github" })` when the user asks to re-check.

2. **GitHub authenticated (`authStatus: "connected"` or `"local_cli"`) -> `stepId: "trigger"`**
   - Call `lody_bot_connector({ action: "present_setup_step", pluginId: "github", stepId: "trigger" })`.
   - The card pre-populates `suggestedRepos` from the workspace, lets the user pick repositories (`owner/repo`), event kinds (`issue.opened`, `issue.commented`, `pr.opened`, `pr.review_requested`, `workflow_run.failed`, `release.published`), optional labels, `excludeBots`, and policy mode (`summarize_and_notify` vs `auto_delegate`).
   - When the user clicks **Propose GitHub Trigger**, call `lody_bot_trigger({ action: "propose", ... })` with their chosen repositories, events, instruction, and policyMode so Lody renders the 1-click confirmation card. Nothing runs until the user clicks Enable.

## Troubleshooting Common GitHub Errors

- **HTTP `401` / authentication expired**: Run `gh auth status` or `gh auth login` on the machine hosting the Bot (or reconnect GitHub in Lody Settings), then re-check with `lody_bot_connector({ action: "inspect", pluginId: "github" })`.
- **Private repository returns `404` or `403`**: The authenticated GitHub token lacks `repo` read access for that repository or org SSO authorization has not been granted.
- **HTTP `403` / `429` rate limit**: Increase `pollIntervalSec` (minimum `30`, default `60`, max `3600`) or reduce the number of monitored repositories (`max 16` per trigger).
- **Bot comments or Dependabot triggering loops**: Keep `excludeBots: true` (default) enabled on the trigger.

## When to Use Custom GenUI

Author a custom `genui` block only for non-standard needs outside the preset cards (e.g., designing a multi-repo label triage matrix, comparing `summarize_and_notify` vs `auto_delegate` blast radius, or diagnosing a rate-limit/permission error). Never request raw PATs or credentials in chat or GenUI `<Input>`.
