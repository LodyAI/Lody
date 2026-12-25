<p align="center">
  <a href="https://lody.ai/">
    <img src="./site-docs/public/landing/icon-transparent.png" alt="Lody" width="84" />
  </a>
</p>

<h1 align="center">Lody</h1>

<p align="center">
  <b>One workspace for all your coding agents.</b>
</p>

<p align="center">
  Run Claude Code, Codex, and more on your own machines. Work live with teammates from any device.
</p>

<p align="center">
  <a href="https://lody.ai/download/"><b>Download</b></a>
  ·
  <a href="https://lody.ai/docs/">Docs</a>
  ·
  <a href="https://lody.ai/docs/quickstart/">Quickstart</a>
  ·
  <a href="https://apps.apple.com/us/app/lody-run-code-agent-anywhere/id6761373528">iOS</a>
  ·
  <a href="https://play.google.com/store/apps/details?id=ai.lody.android">Android</a>
  ·
  <a href="https://discord.gg/E8mZtMu38s">Discord</a>
</p>

<p align="center">
  <b>English</b> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-hero-en.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-hero-en-light.webp" />
    <img src="./site-docs/public/_docs-assets/readme-hero-en.webp" alt="Lody desktop and iPhone showing the same live team session with Alex Park and Maya Chen collaborating on underwater light shaders" width="100%" />
  </picture>
</p>

- **Multiplayer on your own machines.** Teammates open the same running session and send the next prompt.
- **Every device, connected.** One command adds a computer or server. Continue on native iOS or Android.
- **Different agents, different machines.** Switch mid-chat, or let one agent put others to work.
- **Test beside the chat.** Operate a remote iOS or Android simulator, or annotate a live web page directly.

## Quick start

1. **Install and sign in:** Download from [lody.ai/download](https://lody.ai/download/) (or on macOS run `brew install --cask lody`) and sign in. Pair with the native [iOS](https://apps.apple.com/us/app/lody-run-code-agent-anywhere/id6761373528) or [Android](https://play.google.com/store/apps/details?id=ai.lody.android) app to keep going away from your desk.
2. **Connect an agent:** Open **Settings -> AI Providers** to add and sign in to Claude Code, Codex, or another [supported provider](https://lody.ai/docs/ai-providers/).
3. **Open a project and start:** Pick a local folder (or run `lody app .` in any directory) and send your first message. Already using Claude Code or Codex? Your `CLAUDE.md`, `AGENTS.md`, skills, and existing terminal commands stay untouched, and you can import local history.
4. **Connect a remote server or cloud VM (optional):**

macOS / Linux:

```bash
curl -fsSL 'https://api.lody.ai/install.sh' | sh -s -- --channel 'stable'
```

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((irm 'https://api.lody.ai/install.ps1'))) -Channel 'stable'
```

<details>
<summary>Inspect script, installer options, npm, and CLI usage</summary>

- **Inspect first:** `curl -fsSL 'https://api.lody.ai/install.sh' | less`. The installer downloads a SHA-256-verified runtime with bundled Node.js (no system Node required), signs in, and starts the daemon.
- **Options:** `--channel stable|next|nightly`, `--no-start`, `--no-modify-path`, `--replace` (PowerShell: `-Channel`, `-NoStart`, `-NoModifyPath`, `-Replace`).
- **Headless machines:** Without a browser, the installer prints a sign-in link; or choose **Add machine -> Command line** in the app for a one-time pairing token.
- **Updates & npm:** macOS and Linux daemons update remotely; Windows reruns the installer. `npm install -g lody` and `npx lody` are available but not auto-updated by Lody.
- **Script from the terminal or call from other agents** (full [CLI reference](https://lody.ai/docs/cli/)):

```bash
lody session create --workspace my-team --agent-role reviewer \
  --repo owner/repo --wait "Review PR #142 for regressions"

lody session chat <session-id> --steer "Check token refresh race conditions first"

# Let external agents or bots dispatch tasks to Lody
npx skills add LodyAI/skills --skill lody-cli -g
```

</details>

## See it work

### Work live with teammates, from desktop or phone

Share a running session on your own machine instead of sending screenshots or static snapshots: grant **team read-only** access (so teammates can follow and `@`-mention it in their own sessions) or **team edit** access so anyone can inspect diffs and send follow-ups while your machine keeps working. Personal computers stay private by default with unshared local folders hidden, or you can keep a dedicated shared machine for team runs; review diffs, switch agents, and approve permissions from native [iOS and Android](https://lody.ai/docs/mobile/) apps. See [Team workspaces](https://lody.ai/docs/team/).

<!-- Video demo: mobile-team-handoff -->

### Let one agent delegate across machines

Save reusable `@Role` presets (machine, agent, model, permissions, and instructions) so one coordinator agent can delegate across your machines in isolated Git worktrees: for example, send `@fixer` to patch a bug, have a read-only `@reviewer` inspect the diff and send P0/P1 findings back, and hand you the final summary to merge. [Watch the orchestration walkthrough](https://lody.ai/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/).

<!-- Video demo: orchestrate-agents -->

### Switch agents without starting over

Hit a 5-hour limit or want a second model? Hand the same thread and uncommitted files to another agent, open a child chat on the same worktree for an in-place review, or turn on one-click recovery after Claude quota resets. [Watch the 27s walkthrough](https://lody.ai/blog/guides/switch-claude-code-codex-antigravity/).

<!-- Video demo: switch-agents -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-switch-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-switch-light.webp" />
    <img src="./site-docs/public/_docs-assets/readme-switch-dark.webp" alt="Switching mid-conversation from Claude Code to Codex in Lody with the new test file diff open beside the thread" width="100%" />
  </picture>
</p>

### Preview web apps and mobile simulators beside the chat

Check real mobile layouts in a live remote **iOS Simulator or Android Emulator** next to the thread, or point and annotate remote web dev servers in [Lody Preview](https://lody.ai/docs/preview/) with your local browser cookies imported.

<!-- Video demo: preview-simulator-delivery -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-simulator-en.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-simulator-en-light.webp" />
    <img src="./site-docs/public/_docs-assets/readme-simulator-en.webp" alt="Interactive iPhone 16 Pro simulator running beside a shared Lody agent session" width="100%" />
  </picture>
</p>

**Also built in:**

- **[GenUI](https://lody.ai/docs/genui/):** Agents render interactive widgets natively across desktop and mobile.
- **[Auto Delivery](https://lody.ai/docs/automations/) & private GitLab:** Keeps watching GitHub Merge Queues and GitLab MRs (including self-hosted internal GitLab connected directly from your machine, with no public exposure) to fix failing CI and merge conflicts even after you close the app.
- **[Automations](https://lody.ai/docs/automations/) & Goal mode:** Wait on external conditions (like a staging `/health` check), supervise long-running test commands that wake the agent when done, or keep a persistent Goal across turns until checks pass.
- **[Today](https://lody.ai/docs/today-notes/):** Daily outlines with live `@session` mentions and one-click conversion to agent tasks.
- **[CLI & Agent Skill](https://lody.ai/docs/cli/):** Dispatch roles from scripts or CI with `lody session create --wait` / `--steer`, or install `npx skills add LodyAI/skills --skill lody-cli -g` so other agents and bots can delegate to Lody.

<details>
<summary>Preview: Today daily outliner & scheduled runs</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-today-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-today-light.webp" />
    <img src="./site-docs/public/_docs-assets/readme-today-dark.webp" alt="Lody Today daily outliner with task checklists and inline code notes alongside active workspace sessions" width="100%" />
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-schedules-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-schedules-light.webp" />
    <img src="./site-docs/public/_docs-assets/readme-schedules-dark.webp" alt="Lody Schedules running recurring tasks across Codex, Claude Code, and Devin CLI" width="100%" />
  </picture>
</p>

</details>

## Open source, privacy, and pricing

- **Licenses & builds:** This repository is Apache-2.0, except where noted. The native mobile clients include AGPL-3.0 code; see the [mobile licenses](apps/mobile/README.md#licenses-and-acknowledgements). Building from source (`pnpm start:local` / `pnpm build`) runs locally with no account, no product-cloud requests, and telemetry disabled. Official desktop and mobile releases require sign-in for cloud sync.
- **Credentials, data, and telemetry:** API keys and OAuth tokens stay on the machine running the agent, and machines stay private until shared. In ordinary cloud workspaces, Lody servers and authorized members can read synced conversations, code, and attachments; Lody does not use them to train models. Official cloud apps send usage analytics to PostHog by default (excluding conversation content, credentials, and raw paths), which can be turned off in settings. See the [Privacy Policy](https://lody.ai/privacy/).
- **Local-first & E2EE:** Collaborative state is built on [Loro](https://loro.dev/) and Flock CRDTs, with plaintext workspace export and import. End-to-end encrypted workspaces are launching soon.
- **Pricing:** Free forever tier available; bring your own model subscription or API key with no token markup. See [Pricing](https://lody.ai/price/).

## Repository

Follow updates on [X](https://x.com/lody_ai) or join [Discord](https://discord.gg/E8mZtMu38s). See [CONTRIBUTING.md](./CONTRIBUTING.md) for building from source, the community PR size policy, and release workflow, and [SECURITY.md](./SECURITY.md) for vulnerability reporting.

<details>
<summary>Repository layout</summary>

- `apps/cli` — Connect machines and run coding agents
- `apps/cli-rs` — Rust CLI and app-server workspace
- `apps/electron` — Lody desktop app
- [`apps/mobile`](apps/mobile/README.md) — Native iOS and Android clients
- [`apps/mobile-capacitor`](apps/mobile-capacitor/README.md) — Capacitor cloud client for iOS and Android
- `packages/acp-extension-*` — ACP extension submodule workspaces (`core` plus provider adapters; Kimi and Pi stay outside the root pnpm graph)
- `packages/cli-supervisor` — CLI process supervisor
- `packages/client-e2ee` — Shared browser/mobile cloud E2EE composition
- `packages/cloud-api` — Optional-cloud protocol names and DTOs
- `packages/code-review-helper` — Code review helper CLI utilities
- `packages/code-review-viewer` — Self-contained HTML viewer for `lody review`
- `packages/components` — Shared workspace UI
- `packages/configs` — Shared TypeScript and workspace configuration
- `packages/e2ee-client` — Personal-device E2EE host
- `packages/e2ee-core` — End-to-end encryption library: signed ledger, key delivery, services, and adapters ([reading guide](packages/e2ee-core/README.md); product hosts: [workspace bootstrap](.agents/docs/e2ee-workspace-bootstrap.md))
- `packages/e2ee-lab` — Local adversarial consumers and persistence probes for `@lody/e2ee-core`
- `packages/e2ee-machine-sharing` — Machine-service sharing policy
- `packages/genui` — Generative UI surface runtime
- `packages/ignore` — Gitignore-aware directory walker and filesystem watcher
- `packages/iroh-native` — Native iroh transport for encrypted-workspace RPC ([rules](packages/iroh-native/AGENTS.md))
- `packages/loro-streams-rpc` — RPC over Loro Streams
- `packages/platform` — Platform capabilities and integrations
- `packages/plugin-sdk` — Internal Lody extension contracts
- `packages/shared` — Shared schemas, protocols, and utilities
- `packages/turn-diff-store` — Local content-addressed turn snapshots
- `packages/ui` — Base UI primitives and StyleX design tokens
- `packages/views` — Shared view tokens and surface primitives
- `site-docs` — Website, documentation, and blog
- [`skills`](https://github.com/LodyAI/skills) — Official Agent skills submodule (`LodyAI/skills`), including `lody` and `lody-cli`

</details>

## Mobile and upstream credit

Lody's native iOS and Android clients live in [apps/mobile](apps/mobile/README.md) and maintain independent native build toolchains; see the mobile README for build setup and architecture.

The iOS client is built directly on **[Innei's lody-ios](https://github.com/Innei/lody-ios)**. We thank [Innei](https://github.com/Innei) and the upstream contributors for the native app, chat experience, application architecture, and Loro/Flock protocol runtime that made this work possible. Android also reuses a provenance-tracked snapshot of that runtime. This is substantial foundational work, not merely inspiration. Upstream licenses, notices, and additional acknowledgements are preserved in the [mobile credits](apps/mobile/README.md#credits-and-origins).
