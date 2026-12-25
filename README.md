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
  Open-source workspace to run Claude Code, Codex, and more on your own machines — live with teammates from any device.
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

- **Multiplayer on your own machines.** Keep threads private, share with specific teammates, or open live sessions to your workspace.
- **Every device, connected.** One command adds a computer or server. Continue on native iOS or Android.
- **Different agents, different machines.** Switch mid-chat, or let one agent delegate to others with `@Role`.
- **Test beside the chat.** Operate a remote iOS or Android simulator, or annotate a live web page directly.

## Quick start

1. **Install and sign in:** Download from [lody.ai/download](https://lody.ai/download/) (or on macOS run `brew install --cask lody`) and sign in. Pair with the native [iOS](https://apps.apple.com/us/app/lody-run-code-agent-anywhere/id6761373528) or [Android](https://play.google.com/store/apps/details?id=ai.lody.android) app to keep going away from your desk.
2. **Connect an agent:** Open **Settings -> AI Providers** to add and sign in to Claude Code, Codex, or another [supported provider](https://lody.ai/docs/ai-providers/).
3. **Open a project and start:** Pick a local folder or GitHub/GitLab repository and send your first message. Already using Claude Code or Codex? Your `CLAUDE.md`, `AGENTS.md`, skills, and existing terminal commands stay untouched, and you can import local history.

### Connect a remote server or cloud VM (optional)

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
- **Script from the terminal or CI** (full [CLI reference](https://lody.ai/docs/cli/)):

```bash
lody session create --workspace my-team --agent-role reviewer \
  --repo owner/repo --wait "Review PR #142 for regressions"

lody session chat <session-id> --steer "Check token refresh race conditions first"
```

</details>

## See it work

### Share live sessions with your team

Browse active teammate sessions by avatar in **All Tasks**, and control visibility per conversation: keep a thread **Private**, **Add member** to share with specific teammates, open it to the workspace (**Team read-only** or **Team can edit** on shared machines), or **Publish to the web** as a public read-only link for reviews and handoffs. [Team sharing docs →](https://lody.ai/docs/team/)

<p>
  <a href="https://lody.ai/docs/team/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-team-sharing-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-team-sharing-en-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-team-sharing-en.webp" alt="Lody All Tasks sidebar with teammate avatars beside the Team access popover showing Private, Team read-only, Add member, and Publish to the web options" width="800" />
    </picture>
  </a>
</p>

### Switch agents mid-chat

Hit a 5-hour quota limit or want a second model to verify the fix? Hand the same thread and uncommitted files between Claude Code, Codex, Antigravity, Kimi, or any ACP agent — or enable one-click recovery when Claude quota resets. [Read the walkthrough →](https://lody.ai/blog/guides/switch-claude-code-codex-antigravity/)

<p>
  <a href="https://lody.ai/blog/guides/switch-claude-code-codex-antigravity/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/switch-agents.poster.jpg" />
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
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/today-workflow.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/today-workflow.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/today-workflow.poster.jpg" alt="Dragging active sessions into Today, converting outline items into agent tasks, and pinning Today beside the chat" width="800" />
    </picture>
  </a>
</p>

### Land PRs with Auto Delivery

Track open GitHub PRs and GitLab MRs across repositories in one [Pull Requests](https://lody.ai/docs/github/) view with live CI, merge-queue status, and linked sessions. Turn on [Auto Delivery](https://lody.ai/docs/automations/) to fix failing CI, resolve conflicts, and merge PRs automatically — including self-hosted internal GitLab. [Docs →](https://lody.ai/docs/automations/)

<p>
  <a href="https://lody.ai/docs/automations/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/prs-delivery.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/prs-delivery.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/prs-delivery.poster.jpg" alt="Pull Requests view showing open GitHub PRs, failing checks, merge queue status, and linked conversations" width="800" />
    </picture>
  </a>
</p>

### Inspect remote files, diffs & terminal beside the chat

Browse the remote project file tree, review syntax-highlighted branch and uncommitted diffs on any connected machine, and run commands in the integrated terminal without leaving the conversation. [Workspace tools →](https://lody.ai/docs/diff-viewer/)

<p>
  <a href="https://lody.ai/docs/diff-viewer/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/side-panel.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/side-panel.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/side-panel.poster.jpg" alt="Right-side workspace panel switching from the remote file tree to syntax-highlighted diffs with the integrated terminal running git diff --stat below" width="800" />
    </picture>
  </a>
</p>

### Test with live mobile simulators & Web Preview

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

### Let one agent orchestrate others with `@Role`

Save machine, agent harness, model, permissions, and instructions as reusable [`@Role`](https://lody.ai/docs/agent-roles/) presets — then let one coordinator fan out sub-conversations across different harnesses and OS targets (macOS, Linux, Windows) in isolated Git worktrees (on the same machine for local projects, or across machines for GitHub/GitLab repositories) and report back once settled. [Orchestration guide →](https://lody.ai/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/)

<p>
  <a href="https://lody.ai/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/">
    <picture>
      <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-demos/orchestrate-roles-light.poster.jpg" />
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/orchestrate-roles.poster.jpg" />
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-demos/orchestrate-roles.webp" type="image/webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-demos/orchestrate-roles-light.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/orchestrate-roles.poster.jpg" alt="Lody session mentioning @iOS-Triage and fanning out 10 parallel child sessions nested in the sidebar across Codex, Claude Code, Antigravity, Kimi Code, Pi, and @iOS-Triage to triage open issues, then reporting a prioritized v2.4 cut list" width="800" />
    </picture>
  </a>
</p>

### Let agents drive Lody via built-in MCP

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

### Triage threads in Status view

Drag conversations across custom sidebar sections, snooze non-urgent work to **Later** until you need it, or **Settle** finished threads out of **Focus**. [Sessions docs →](https://lody.ai/docs/session/)

<p>
  <a href="https://lody.ai/docs/session/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-status-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-status-en-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-status-en.webp" alt="Status view sidebar showing Pinned, Release v2.4 custom section, Focus, Later, and Settled sections alongside the Later and Settle context menu" width="800" />
    </picture>
  </a>
</p>

### Fork any turn or copy full context

**Fork** any turn into a new tab or fresh Git worktree to explore an alternate approach without disturbing the original thread, or copy the full conversation context as Markdown. [Sessions docs →](https://lody.ai/docs/session/)

<p>
  <a href="https://lody.ai/docs/session/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/fork-share.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/fork-share.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/fork-share.poster.jpg" alt="Opening the Fork menu on a message to branch into a new tab or fresh Git worktree and copy context as Markdown" width="800" />
    </picture>
  </a>
</p>

### Interact with native GenUI widgets

Agents render interactive [GenUI](https://lody.ai/docs/genui/) controls — sliders, tables, and visual previews — natively across desktop and mobile. [Docs →](https://lody.ai/docs/genui/)

<p>
  <a href="https://lody.ai/docs/genui/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/genui-en.poster.jpg" />
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-demos/genui-en.webp" type="image/webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-demos/genui-en-light.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/genui-en.poster.jpg" alt="Interactive GenUI cost slider rendered natively inside a Lody conversation" width="720" />
    </picture>
  </a>
</p>

### Schedule any message or recurring task

Turn any new message into a one-shot delayed prompt or a recurring [Schedule](https://lody.ai/docs/scheduled-tasks/) directly from the chat composer — slide to pick a time, flip **Repeat**, and let it run on schedule. You can also dispatch roles from scripts or CI with [`lody session create --wait`](https://lody.ai/docs/cli/), or install `npx skills add LodyAI/skills --skill lody-cli -g` so external agents can drive Lody directly. [Schedules & CLI docs →](https://lody.ai/docs/scheduled-tasks/)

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
