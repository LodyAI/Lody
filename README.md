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
  Run Claude Code, Codex, and others on your machines — multiplayer, multi-device, any agent.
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

- **Multiplayer on your machines.** Keep threads private, share with teammates, or open live sessions to your workspace.
- **Every device, connected.** One command adds a machine. Continue on native iOS or Android.
- **Different agents, different machines.** Switch mid-chat, or let one agent delegate to others with `@Role`.
- **Test beside the chat.** Operate a remote iOS or Android simulator, or annotate a live web page directly.

<p align="center">
  <a href="https://lody.ai/docs/ai-providers/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-agents-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-agents-en-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-agents-en.webp" alt="Built-in Lody providers: Codex, Claude Code, Antigravity, Grok, Pi, Kimi Code, Devin, DeepSeek Harness, MiniMax Code, Bub, Dimcode, plus any ACP agent" width="800" />
    </picture>
  </a>
</p>

<p align="center">
  <sub>
    11 built-in <a href="https://lody.ai/docs/ai-providers/">providers</a>, 3 Claude-compatible presets (GLM, MiMo, MiniMax), and the open <a href="https://agentclientprotocol.com/get-started/registry">ACP Registry</a>.<br />
    Any <a href="https://lody.ai/docs/acp-feature-support/">ACP</a>-compatible agent works — or implement ACP to connect your own harness.
  </sub>
</p>

## Quick start

1. **Install and sign in:** Download from [lody.ai/download](https://lody.ai/download/) (or `brew install --cask lody` on macOS) and sign in. Pair the native [iOS](https://apps.apple.com/us/app/lody-run-code-agent-anywhere/id6761373528) or [Android](https://play.google.com/store/apps/details?id=ai.lody.android) app to keep going from anywhere.
2. **Connect an agent:** Open **Settings → AI Providers** to add Claude Code, Codex, or another [supported provider](https://lody.ai/docs/ai-providers/).
3. **Open a project and start coding:** Pick a local folder or GitHub/GitLab repo. Already using Claude Code or Codex? Your local agent configs, plugins, skills, `CLAUDE.md` / `AGENTS.md`, and terminal commands carry over untouched — and you can import local history.

### Connect a remote server or cloud VM (optional)

macOS / Linux:

```bash
curl -fsSL https://api.lody.ai/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://api.lody.ai/install.ps1 | iex
```

<details>
<summary>Inspect script, installer options, and npm</summary>

- **Inspect first:** `curl -fsSL https://api.lody.ai/install.sh | less`. The installer downloads a SHA-256-verified runtime with bundled Node.js (no system Node required), signs in, and starts the daemon.
- **Options:** `--channel stable|nightly`, `--no-start`, `--no-modify-path`, `--replace` (PowerShell: `-Channel`, `-NoStart`, `-NoModifyPath`, `-Replace`).
- **Headless machines:** Without a browser, the installer prints a sign-in link; or choose **Add machine → Command line** in the app for a one-time pairing token.
- **Updates & npm:** macOS and Linux daemons update via `lody upgrade`; Windows reruns the installer. `npm install -g lody` and `npx lody` are available but not auto-updated.

</details>

## In practice

### Share live sessions

Browse active teammate sessions by avatar in **All Tasks** and control visibility per conversation: keep it **Private**, **Add member** to share with specific people, open it to the workspace (**Team read-only** or **Team can edit** on shared machines), or **Publish to the web** as a public read-only link. [Docs →](https://lody.ai/docs/team/)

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

Hit a quota limit or want a second opinion? Hand the same thread and uncommitted files between Claude Code, Codex, Antigravity, Kimi, or any ACP agent — or enable auto-resume when Claude quota resets. [Walkthrough →](https://lody.ai/blog/guides/switch-claude-code-codex-antigravity/)

<p>
  <a href="https://lody.ai/blog/guides/switch-claude-code-codex-antigravity/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/switch-agents.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/switch-agents.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/switch-agents.poster.jpg" alt="Switching mid-chat from Claude Code to Codex while keeping conversation context and uncommitted changes" width="800" />
    </picture>
  </a>
</p>

### Orchestrate with `@Role`

Bundle a machine, agent, model, and instructions into a reusable [`@Role`](https://lody.ai/docs/agent-roles/). One coordinator fans out parallel sub-conversations — across different agents, OS targets, and machines for GitHub/GitLab repos — each in its own Git worktree, reporting back when done. Local projects stay on the same machine. [Guide →](https://lody.ai/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/)

<p>
  <a href="https://lody.ai/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-orchestrate-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-orchestrate-en-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-orchestrate-en.webp" alt="Lody session mentioning @iOS-Triage and fanning out 10 parallel child sessions nested in the sidebar across Codex, Antigravity, Claude Code, Pi, Kimi Code, and @iOS-Triage" width="800" />
    </picture>
  </a>
</p>

### Run your day from Today

Drag running sessions into [Today](https://lody.ai/docs/today-notes/) to watch live status, turn outline bullets into agent tasks in one click, and pin Today beside the workspace to jump between active threads. [Docs →](https://lody.ai/docs/today-notes/)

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

Track GitHub PRs and GitLab MRs across repos in one [Pull Requests](https://lody.ai/docs/github/) view with live CI, merge-queue status, and linked sessions. Turn on [Auto Delivery](https://lody.ai/docs/automations/) to fix failing CI, resolve conflicts, and merge automatically — including self-hosted GitLab. [Docs →](https://lody.ai/docs/automations/)

<p>
  <a href="https://lody.ai/docs/automations/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/prs-delivery.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/prs-delivery.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/prs-delivery.poster.jpg" alt="Pull Requests view showing open GitHub PRs, failing checks, merge queue status, and linked conversations" width="800" />
    </picture>
  </a>
</p>

### Files, diffs, terminal — without leaving

Browse the remote file tree, review syntax-highlighted diffs on any connected machine, and run commands in the integrated terminal — all without leaving the conversation. [Docs →](https://lody.ai/docs/diff-viewer/)

<p>
  <a href="https://lody.ai/docs/diff-viewer/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/side-panel.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/side-panel.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/side-panel.poster.jpg" alt="Right-side workspace panel switching from the remote file tree to syntax-highlighted diffs with the integrated terminal running git diff --stat below" width="800" />
    </picture>
  </a>
</p>

### Simulators & web preview

Operate a remote **iOS Simulator or Android Emulator** next to the thread, or open remote dev servers in the built-in browser / [Lody Preview](https://lody.ai/docs/preview/) (with imported local cookies) to click elements and send annotations straight to the agent. [Docs →](https://lody.ai/docs/preview/)

<p>
  <a href="https://lody.ai/docs/preview/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-sim-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-sim-en-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-sim-en.webp" alt="Interactive iPhone 16 Pro simulator running beside a shared Lody agent session" width="800" />
    </picture>
  </a>
</p>

## Everyday workflow

### Triage threads

Drag conversations across custom sidebar sections, snooze non-urgent work to **Later**, or **Settle** finished threads out of **Focus**. [Docs →](https://lody.ai/docs/session/)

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

**Fork** any turn into a new tab or fresh Git worktree to explore an alternate approach without disturbing the original, or copy the full conversation as Markdown. [Docs →](https://lody.ai/docs/session/)

<p>
  <a href="https://lody.ai/docs/session/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/fork-share.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/fork-share.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/fork-share.poster.jpg" alt="Opening the Fork menu on a message to branch into a new tab or fresh Git worktree and copy context as Markdown" width="800" />
    </picture>
  </a>
</p>

### Native GenUI controls

Agents render interactive [GenUI](https://lody.ai/docs/genui/) controls — sliders, tables, visual previews — natively on desktop and mobile. [Docs →](https://lody.ai/docs/genui/)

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

### Schedule any message

Turn any message into a delayed prompt or a recurring [Schedule](https://lody.ai/docs/scheduled-tasks/) from the chat composer — pick a time, flip **Repeat**, done. [Docs →](https://lody.ai/docs/scheduled-tasks/)

<p>
  <a href="https://lody.ai/docs/scheduled-tasks/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-schedule-send-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-schedule-send-en-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-schedule-send-en.webp" alt="Schedule send dialog over the Lody chat composer showing the time slider and Repeat toggle to turn any message into a recurring scheduled task" width="800" />
    </picture>
  </a>
</p>

### Built-in Lody MCP

Every agent in Lody automatically receives **Lody's built-in MCP server** — alongside 15 one-click OAuth [MCP integrations](https://lody.ai/docs/mcp/) (Linear, Sentry, Notion, Supabase, Figma, or custom `stdio` / HTTP servers) with per-turn toggles:

- **Orchestrate other agents:** Spin up child sessions, live-steer running threads, read transcripts, and poll batch status — all from inside a conversation.
- **Automate on a schedule:** Create recurring tasks and register condition-driven workflows that fire without manual intervention.
- **Control the workspace:** Read and edit **Today** notes, manage `@Role` presets, launch iOS/Android simulator & web previews, and configure MCP servers.

[Docs →](https://lody.ai/docs/mcp/)

<p>
  <a href="https://lody.ai/docs/mcp/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/landing/workflow/mcp-en.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/landing/workflow/mcp-en-light.webp" />
      <img src="./site-docs/public/landing/workflow/mcp-en.webp" alt="One-click OAuth MCP integrations in Lody including Linear, Sentry, Notion, and Supabase" width="800" />
    </picture>
  </a>
</p>

## Lody CLI

The `lody` CLI runs the background **daemon** that connects any machine to Lody, and gives CI pipelines, shell scripts, and **Personal Agents** (GrokBot, Muse, Dot) a direct way to dispatch, steer, and monitor coding agents inside Lody. [CLI reference →](https://lody.ai/docs/cli/) · [Lody Skills →](https://lody.ai/docs/lody-skills/)

```bash
# Sign in, run the background daemon, and register a local repo
lody login                                # interactive login (or --auth <cli-token> for headless/CI)
lody daemon start                         # background daemon (status | logs | restart | stop | upgrade)
lody project add .

# Dispatch, steer, and observe agents inside Lody
lody session create --workspace my-team --agent-role reviewer \
  --repo owner/repo --wait "Review PR #142 for regressions"
lody session chat <sessionId> --steer "Check token refresh race first"
lody session observe <sessionId> --jsonl --follow
lody session history <sessionId> --limit 20

# Control Today notes, schedules, automations, and workspace resources
lody today add --todo "Verify v2.4 OAuth proxy fix"
lody schedule list                        # create | edit | pause | resume | run
lody automation list                      # register | run | cancel condition-driven waits
lody machine list && lody agent-role list

# Open the local-first browser UI without Electron (requires built @lody/local-web)
lody web                                  # loopback bridge on http://127.0.0.1:3456
```

> Prefer running the open-source workspace in your browser instead of Electron? Run `pnpm start:web` from this repo or see [`apps/local-web/README.md`](./apps/local-web/README.md).

**Connect Personal Agents (GrokBot, Muse, Dot):** Install the official [`lody-cli` skill](https://lody.ai/docs/lody-skills/) so external agents can discover your workspaces, machines, and `@Role` presets and orchestrate Lody safely:

```bash
npx skills add LodyAI/skills --skill lody-cli -g
```

---

<p align="center">
  <a href="https://lody.ai/price/">Pricing</a>
  ·
  <a href="https://lody.ai/privacy/">Privacy</a>
  ·
  <a href="https://lody.ai/llms.txt">llms.txt</a>
  ·
  <a href="./CONTRIBUTING.md">Contributing</a>
  ·
  <a href="./SECURITY.md">Security</a>
  ·
  <a href="https://x.com/lody_ai">X</a>
  ·
  <a href="https://discord.gg/E8mZtMu38s">Discord</a>
</p>
