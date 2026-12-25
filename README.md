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

<table>
  <tr>
    <td width="38%" valign="top">
      <h3>Switch agents mid-chat</h3>
      <p>Hit a 5-hour quota limit or want a second model to verify the fix? Hand the same thread and uncommitted files between Claude Code, Codex, Gemini, Kimi, or any ACP agent — or enable one-click recovery when Claude quota resets.</p>
      <p><a href="https://lody.ai/blog/guides/switch-claude-code-codex-antigravity/">Read the walkthrough →</a></p>
    </td>
    <td width="62%" valign="top">

https://github.com/user-attachments/assets/32017453-5585-4a03-bd21-67f6749adb6a

</td>
  </tr>
  <tr>
    <td width="38%" valign="top">
      <h3>Run your day from Today</h3>
      <p>Drag any running session into <a href="https://lody.ai/docs/today-notes/">Today</a> to watch its live status, convert nested outline bullets into a new agent task in one click, and pin Today beside the workspace to jump straight between active threads.</p>
      <p><a href="https://lody.ai/docs/today-notes/">Today notes docs →</a></p>
    </td>
    <td width="62%" valign="top">

https://github.com/user-attachments/assets/be61d508-1e78-4bb9-b6c7-063f15bdcbe7

</td>
  </tr>
  <tr>
    <td width="38%" valign="top">
      <h3>Pull Requests view &amp; Auto Delivery</h3>
      <p>Track open GitHub PRs and GitLab MRs across repositories in one <a href="https://lody.ai/docs/github/">Pull Requests</a> view with live CI, merge-queue status, and linked sessions. Turn on <a href="https://lody.ai/docs/automations/">Auto Delivery</a> to fix failing CI, resolve conflicts, and land PRs in the background — including self-hosted internal GitLab.</p>
      <p><a href="https://lody.ai/docs/automations/">Auto Delivery docs →</a></p>
    </td>
    <td width="62%" valign="top">

https://github.com/user-attachments/assets/cd00ddbe-74f2-4263-b854-723bb5c717be

</td>
  </tr>
  <tr>
    <td width="38%" valign="top">
      <h3>Remote files, diffs &amp; terminal beside the chat</h3>
      <p>Inspect syntax-highlighted branch and uncommitted diffs on any connected machine, browse remote project files, and drop into the integrated terminal without leaving the conversation.</p>
      <p><a href="https://lody.ai/docs/diff-viewer/">Workspace tools →</a></p>
    </td>
    <td width="62%" valign="top">

https://github.com/user-attachments/assets/2e71bfb1-a666-4403-9d4d-35915138a79f

</td>
  </tr>
  <tr>
    <td width="38%" valign="top">
      <h3>Live mobile simulators &amp; Web Preview</h3>
      <p>Operate a remote <b>iOS Simulator or Android Emulator</b> next to the thread, or open remote web dev servers in the built-in browser / <a href="https://lody.ai/docs/preview/">Lody Preview</a> (with imported local cookies) to click elements and send annotations straight to your agent.</p>
      <p><a href="https://lody.ai/docs/preview/">Preview &amp; simulators →</a></p>
    </td>
    <td width="62%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-simulator-en.webp" />
        <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-simulator-en-light.webp" />
        <img src="./site-docs/public/_docs-assets/readme-simulator-en.webp" alt="Interactive iPhone 16 Pro simulator running beside a shared Lody agent session" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="38%" valign="top">
      <h3>Multi-agent <code>@Role</code> &amp; built-in Lody MCP</h3>
      <p>Save machine, agent, model, permissions, and instructions as reusable <a href="https://lody.ai/docs/agent-roles/"><code>@Role</code></a> presets so one coordinator delegates across machines in isolated Git worktrees. Through <b>Lody's built-in MCP</b>, agents can drive Lody itself — create and steer child sessions, read history, edit Today, manage schedules, start simulator previews, and configure MCPs.</p>
      <p><a href="https://lody.ai/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/">Orchestration guide →</a></p>
    </td>
    <td width="62%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/landing/workflow/mcp-en.webp" />
        <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/landing/workflow/mcp-en-light.webp" />
        <img src="./site-docs/public/landing/workflow/mcp-en.webp" alt="Lody MCP integrations and agent orchestration controls" width="100%" />
      </picture>
    </td>
  </tr>
</table>

## Built for daily speed

<table>
  <tr>
    <td width="50%" valign="top">

https://github.com/user-attachments/assets/f583545e-3a33-44ef-a0af-05cf1e8e7fa4

<b>Status view, custom groups &amp; Settle / Snooze</b><br />
Drag conversations smoothly across custom sidebar groups, <b>Snooze (Later)</b> work until you need it, or <b>Settle</b> finished threads out of Focus.

</td>
    <td width="50%" valign="top">

https://github.com/user-attachments/assets/58d4e68e-b81d-41d6-b3a0-a53ed4c7d573

<b>Fork, live share &amp; copy context</b><br />
<b>Fork</b> any turn into a new tab or fresh Git worktree, <b>Share</b> live sessions with teammates (read-only or edit, plus native <a href="https://lody.ai/docs/mobile/">iOS &amp; Android</a>), or copy full context as Markdown.

</td>
  </tr>
  <tr>
    <td width="50%" valign="top">

https://github.com/user-attachments/assets/04e1fca3-068a-4f85-ac8e-dc63ab0865fa

<b>GenUI native widgets</b><br />
Agents render interactive <a href="https://lody.ai/docs/genui/">GenUI</a> controls — sliders, tables, and visual previews — natively across desktop and mobile.

</td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-schedules-dark.webp" />
        <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-schedules-light.webp" />
        <img src="./site-docs/public/_docs-assets/readme-schedules-dark.webp" alt="Lody Schedules running recurring tasks across Codex, Claude Code, and Devin CLI" width="100%" />
      </picture>
      <br />
      <b>CLI, Agent Skills &amp; Schedules</b><br />
      Dispatch roles from scripts or CI with <a href="https://lody.ai/docs/cli/"><code>lody session create --wait</code></a>, install <code>npx skills add LodyAI/skills --skill lody-cli -g</code> so external agents can call Lody, or run recurring <a href="https://lody.ai/docs/scheduled-tasks/">Schedules</a> across agents.
    </td>
  </tr>
</table>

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
