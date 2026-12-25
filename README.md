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
- **Options:** `--channel stable|nightly`, `--no-start`, `--no-modify-path`, `--replace` (PowerShell: `-Channel`, `-NoStart`, `-NoModifyPath`, `-Replace`).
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

### Switch agents mid-chat

Hit a 5-hour quota limit or want a second model to verify the fix? Hand the same thread and uncommitted files between Claude Code, Codex, Gemini, Kimi, or any ACP agent — or enable one-click recovery when Claude quota resets. [Read the walkthrough →](https://lody.ai/blog/guides/switch-claude-code-codex-antigravity/)

<p>
  <a href="https://lody.ai/blog/guides/switch-claude-code-codex-antigravity/">
    <picture>
      <source srcset="./site-docs/public/_docs-assets/readme-demos/switch-agents.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/switch-agents.poster.jpg" alt="Switching mid-chat from Claude Code to Codex while keeping conversation context and uncommitted changes" width="800" />
    </picture>
  </a>
</p>

### Run your day from Today

Drag running sessions into [Today](https://lody.ai/docs/today-notes/) to watch live status, turn nested outline bullets into a new agent task in one click, and pin Today beside the workspace to jump straight between active threads. [Docs →](https://lody.ai/docs/today-notes/)

<p>
  <a href="https://lody.ai/docs/today-notes/">
    <picture>
      <source srcset="./site-docs/public/_docs-assets/readme-demos/today-workflow.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/today-workflow.poster.jpg" alt="Dragging active sessions into Today, converting outline items into agent tasks, and pinning Today beside the chat" width="800" />
    </picture>
  </a>
</p>

### Pull Requests view & Auto Delivery

Track open GitHub PRs and GitLab MRs across repositories in one [Pull Requests](https://lody.ai/docs/github/) view with live CI, merge-queue status, and linked sessions. Turn on [Auto Delivery](https://lody.ai/docs/automations/) to fix failing CI, resolve conflicts, and land PRs in the background — including self-hosted internal GitLab. [Docs →](https://lody.ai/docs/automations/)

<p>
  <a href="https://lody.ai/docs/automations/">
    <picture>
      <source srcset="./site-docs/public/_docs-assets/readme-demos/prs-delivery.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/prs-delivery.poster.jpg" alt="Pull Requests view showing open GitHub PRs, failing checks, merge queue status, and Auto Delivery controls" width="800" />
    </picture>
  </a>
</p>

### Remote files, diffs & terminal beside the chat

Inspect syntax-highlighted branch and uncommitted diffs on any connected machine, browse remote project files, and drop into the integrated terminal without leaving the conversation. [Workspace tools →](https://lody.ai/docs/diff-viewer/)

<p>
  <a href="https://lody.ai/docs/diff-viewer/">
    <picture>
      <source srcset="./site-docs/public/_docs-assets/readme-demos/side-panel.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/side-panel.poster.jpg" alt="Right-side workspace panel switching across syntax-highlighted diffs, remote file tree, and integrated terminal" width="800" />
    </picture>
  </a>
</p>

### Live mobile simulators & Web Preview

Operate a remote **iOS Simulator or Android Emulator** next to the thread, or open remote web dev servers in the built-in browser / [Lody Preview](https://lody.ai/docs/preview/) (with imported local cookies) to click elements and send annotations straight to your agent. [Docs →](https://lody.ai/docs/preview/)

<p>
  <a href="https://lody.ai/docs/preview/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-sim-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-sim-en-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-sim-en.webp" alt="Interactive iPhone 16 Pro simulator running beside a shared Lody agent session" width="800" />
    </picture>
  </a>
</p>

### Multi-agent `@Role` orchestration

Save machine, agent, model, permissions, and instructions as reusable [`@Role`](https://lody.ai/docs/agent-roles/) presets — then `@mention` them in chat so one coordinator delegates work across machines in isolated Git worktrees and cross-checks the results. [Orchestration guide →](https://lody.ai/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/)

<p>
  <a href="https://lody.ai/docs/agent-roles/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-agent-roles-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-agent-roles-en-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-agent-roles-en.webp" alt="Coordinator session delegating parallel worktree tasks to @reviewer on Codex and @ios-fixer on Claude Code using Agent Role presets" width="800" />
    </picture>
  </a>
</p>

### Built-in Lody MCP & integrations

Through **Lody's built-in MCP**, agents can operate Lody itself — create and steer child sessions, read history, edit Today, manage schedules, launch simulator previews, and configure MCPs — alongside one-click OAuth [MCP integrations](https://lody.ai/docs/mcp/) (Linear, Sentry, Notion, Supabase, or any custom server) with per-turn toggles. [MCP docs →](https://lody.ai/docs/mcp/)

<p>
  <a href="https://lody.ai/docs/mcp/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/landing/workflow/mcp-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/landing/workflow/mcp-en-light.webp" />
      <img src="./site-docs/public/landing/workflow/mcp-en.webp" alt="One-click OAuth MCP integrations in Lody including Linear, Sentry, Notion, and Supabase" width="800" />
    </picture>
  </a>
</p>

## Built for daily speed

### Status view, custom groups & Settle / Snooze

Drag conversations smoothly across custom sidebar groups, **Snooze (Later)** work until you need it, or **Settle** finished threads out of Focus. [Sessions docs →](https://lody.ai/docs/session/)

<p>
  <a href="https://lody.ai/docs/session/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-status-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-status-en-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-status-en.webp" alt="Status view diagram showing Pinned threads, custom groups like Release v2.4, Focus, Snooze to Later, and one-click Settle" width="800" />
    </picture>
  </a>
</p>

### Fork, live share & copy context

**Fork** any turn into a new tab or fresh Git worktree, **Share** live sessions with teammates (read-only or edit, plus native [iOS & Android](https://lody.ai/docs/mobile/)), or copy full context as Markdown. [Team sharing →](https://lody.ai/docs/team/)

<p>
  <a href="https://lody.ai/docs/team/">
    <picture>
      <source srcset="./site-docs/public/_docs-assets/readme-demos/fork-share.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/fork-share.poster.jpg" alt="Opening the Fork menu to branch a turn into a new tab or Git worktree and sharing live session access" width="800" />
    </picture>
  </a>
</p>

### GenUI native widgets

Agents render interactive [GenUI](https://lody.ai/docs/genui/) controls — sliders, tables, and visual previews — natively across desktop and mobile. [Docs →](https://lody.ai/docs/genui/)

<p>
  <a href="https://lody.ai/docs/genui/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-demos/genui-en.webp" type="image/webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-demos/genui-en-light.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/genui-en.poster.jpg" alt="Interactive GenUI cost slider rendered natively inside a Lody conversation" width="720" />
    </picture>
  </a>
</p>

### Schedule any message, recurring tasks & CLI

Turn any new message into a one-shot delayed prompt or a recurring [Schedule](https://lody.ai/docs/scheduled-tasks/) directly from the chat composer — slide to pick a time, flip **Repeat**, and let it run in the background. You can also dispatch roles from scripts or CI with [`lody session create --wait`](https://lody.ai/docs/cli/), or install `npx skills add LodyAI/skills --skill lody-cli -g` so external agents can drive Lody directly. [Schedules & CLI docs →](https://lody.ai/docs/scheduled-tasks/)

<p>
  <a href="https://lody.ai/docs/scheduled-tasks/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-schedule-send-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-schedule-send-en-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-schedule-send-en.webp" alt="Schedule send dialog over the Lody chat composer showing the time slider and Repeat toggle to turn any message into a recurring scheduled task" width="800" />
    </picture>
  </a>
</p>

---

<p align="center">
  <a href="https://lody.ai/price/">Pricing</a>
  ·
  <a href="https://lody.ai/privacy/">Privacy</a>
  ·
  <a href="./CONTRIBUTING.md">Contributing</a>
  ·
  <a href="./SECURITY.md">Security</a>
  ·
  <a href="https://x.com/lody_ai">X</a>
  ·
  <a href="https://discord.gg/E8mZtMu38s">Discord</a>
</p>
