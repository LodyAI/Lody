<p align="center">
  <a href="https://lody.ai/zh/">
    <img src="./site-docs/public/landing/icon-transparent.png" alt="Lody" width="84" />
  </a>
</p>

<h1 align="center">Lody</h1>

<p align="center">
  <b>一个工作区，驾驭所有 Coding Agent</b>
</p>

<p align="center">
  在你的机器上运行 Claude Code、Codex 等 Agent——跨设备、多 Agent 并行，需要时随时协作。
</p>

<p align="center">
  <a href="https://lody.ai/zh/download/"><b>下载</b></a>
  ·
  <a href="https://lody.ai/zh/docs/">文档</a>
  ·
  <a href="https://lody.ai/zh/docs/quickstart/">快速开始</a>
  ·
  <a href="https://apps.apple.com/cn/app/lody/id6761373528">iOS</a>
  ·
  <a href="https://play.google.com/store/apps/details?id=ai.lody.android">Android</a>
  ·
  <a href="https://discord.gg/E8mZtMu38s">Discord</a>
</p>

<p align="center">
  <a href="./README.md">English</a> · <b>简体中文</b>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-hero-zh.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-hero-zh-light.webp" />
    <img src="./site-docs/public/_docs-assets/readme-hero-zh.webp" alt="Lody 桌面端与 iPhone 展示多 Agent 并行编码会话" width="100%" />
  </picture>
</p>

- **连接你的所有机器：** 一条命令接入任意机器；原生 iOS 和 Android 客户端随时可用。
- **跨 Agent、跨机器：** 对话中途随时切换 Agent，或用 `@Role` 让一个 Agent 向其他 Agent 派发子任务。
- **在对话旁调试：** 直接操作远程 iOS / Android 模拟器，或在实时网页上点选元素、给 Agent 留批注。
- **需要时随时协作：** 默认私密，可分享给指定成员、整个团队，或发布为公开只读链接。

<p align="center">
  <a href="https://lody.ai/zh/docs/ai-providers/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-agents-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-agents-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-agents-zh.webp" alt="Lody 内置支持的 11 款 Coding Agent：Codex、Claude Code、Antigravity、Grok、Pi、Kimi Code、Devin、DeepSeek Harness、MiniMax Code、Bub、Dimcode，以及任意 ACP Agent" width="800" />
    </picture>
  </a>
</p>

<p align="center">
  <sub>
    内置 11 个 <a href="https://lody.ai/zh/docs/ai-providers/">AI Provider</a>、3 套 Claude 兼容预设（GLM、MiMo、MiniMax），并接入开放的 <a href="https://agentclientprotocol.com/get-started/registry">ACP Registry</a>。<br />
    兼容 <a href="https://lody.ai/zh/docs/acp-feature-support/">ACP</a> 的 Agent 开箱即用；你也可以实现 ACP，接入自己的 Harness。
  </sub>
</p>

## 快速开始

1. **安装并登录：** 前往 [lody.ai/zh/download](https://lody.ai/zh/download/) 下载桌面端（macOS 也可用 `brew install --cask lody`）并登录。安装原生 [iOS](https://apps.apple.com/cn/app/lody/id6761373528) 或 [Android](https://play.google.com/store/apps/details?id=ai.lody.android) 客户端，离开电脑也能继续工作。
2. **连接 Agent：** 打开 **设置 → AI Providers**，添加 Claude Code、Codex 或其他[支持的 Agent](https://lody.ai/zh/docs/ai-providers/)。
3. **打开项目，开始写代码：** 选择本地文件夹或 GitHub / GitLab 仓库。如果你已经在用 Claude Code 或 Codex，本地的 Agent 配置、插件（Plugins）、Skills、`CLAUDE.md` / `AGENTS.md` 和终端命令都能直接沿用，也可导入本地历史会话。

### 接入远程服务器或云主机（可选）

macOS / Linux：

```bash
curl -fsSL https://api.lody.ai/install.sh | sh
```

Windows（PowerShell）：

```powershell
irm https://api.lody.ai/install.ps1 | iex
```

<details>
<summary>先检查再运行、安装参数与 npm</summary>

- **先检查再运行：** 先执行 `curl -fsSL https://api.lody.ai/install.sh | less` 查看脚本内容。安装脚本会下载经过 SHA-256 校验、内置 Node.js 的运行时（无需预装 Node），然后登录并启动 daemon。
- **常用参数：** `--channel stable|nightly`、`--no-start`、`--no-modify-path`、`--replace`（PowerShell 对应 `-Channel`、`-NoStart`、`-NoModifyPath`、`-Replace`）。
- **无浏览器环境：** 安装脚本会打印登录链接；也可以在 App 里选择 **添加机器 → 命令行**，复制带一次性配对令牌的命令。
- **更新与 npm：** macOS 和 Linux 通过 `lody upgrade` 更新 daemon，Windows 重新运行安装脚本即可。也可用 `npm install -g lody` 或 `npx lody`，但需手动更新。

</details>

## 功能一览

### 实时共享会话

在 **全部任务** 中直接查看队友头像和实时状态；每个会话都可单独设置可见范围——默认 **私密**，通过 **添加成员** 分享给指定成员，可设为 **团队只读** / **团队可编辑**，或点击 **发布到网页** 生成公开只读链接。[文档 →](https://lody.ai/zh/docs/team/)

<p>
  <a href="https://lody.ai/zh/docs/team/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-team-sharing-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-team-sharing-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-team-sharing-zh.webp" alt="左侧全部任务列表展示多位队友头像，右侧团队访问弹窗展示私密、团队只读、添加指定成员以及发布到网页等共享模式" width="800" />
    </picture>
  </a>
</p>

### 切换 Agent，不丢上下文

遇到限额，或想换个模型交叉复核时，上下文和未提交改动都会保留，可直接在 Claude Code、Codex、Antigravity、Kimi 或任意 ACP Agent 之间切换；也能一键开启「Claude 限额重置后自动续跑」。[指南 →](https://lody.ai/zh/blog/guides/switch-claude-code-codex-antigravity/)

<p>
  <a href="https://lody.ai/zh/blog/guides/switch-claude-code-codex-antigravity/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/switch-agents.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/switch-agents.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/switch-agents.poster.jpg" alt="在同一个会话里从 Claude Code 切换到 Codex，保留上下文与未提交改动" width="800" />
    </picture>
  </a>
</p>

### 用 `@Role` 编排 Agent

把机器、Agent、模型和指令打包成可复用的 [`@Role`](https://lody.ai/zh/docs/agent-roles/) 预设。一个协调者就能向不同 Agent 和不同操作系统（macOS、Linux、Windows）并行派出子会话，每个子会话都在独立的 Git 工作树中运行，完成后自动汇总结果。本地项目仅限同一台机器；GitHub / GitLab 仓库支持跨机器。[编排指南 →](https://lody.ai/zh/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/)

<p>
  <a href="https://lody.ai/zh/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-orchestrate-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-orchestrate-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-orchestrate-zh.webp" alt="在 Lody 中使用 @iOS-Triage 并在左侧边栏树状展开 10 个并行子会话，跨 Codex、Antigravity、Claude Code、Pi、Kimi Code 与 @iOS-Triage 批量排查 Issue" width="800" />
    </picture>
  </a>
</p>

### 用 Today 大纲安排一天

把运行中的会话拖进 [Today](https://lody.ai/zh/docs/today-notes/) 实时查看状态，把大纲条目一键转成 Agent 任务，再把 Today 固定到左侧，随时切换活跃会话。[文档 →](https://lody.ai/zh/docs/today-notes/)

<p>
  <a href="https://lody.ai/zh/docs/today-notes/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/today-workflow.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/today-workflow.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/today-workflow.poster.jpg" alt="将会话拖入 Today 每日大纲、把大纲条目一键转为 Agent 任务并将 Today 置顶分栏" width="800" />
    </picture>
  </a>
</p>

### 用自动交付推进 PR 合入

在 [Pull Requests](https://lody.ai/zh/docs/github/) 视图中聚合多个仓库的 GitHub PR 与 GitLab MR，直接查看 CI、Merge Queue 状态和关联会话。开启[自动交付](https://lody.ai/zh/docs/automations/)后，会自动修复失败的 CI 检查和合并冲突，并推进合入；内网自建 GitLab 同样支持。[文档 →](https://lody.ai/zh/docs/automations/)

<p>
  <a href="https://lody.ai/zh/docs/automations/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/prs-delivery.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/prs-delivery.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/prs-delivery.poster.jpg" alt="Pull Requests 视图聚合多仓库 GitHub PR、CI 状态、Merge Queue 与关联会话" width="800" />
    </picture>
  </a>
</p>

### 文件、Diff、终端，无需离开会话

无需离开对话，在右侧面板即可浏览远程文件树、查看 Diff，并在内置终端中执行命令。[文档 →](https://lody.ai/zh/docs/diff-viewer/)

<p>
  <a href="https://lody.ai/zh/docs/diff-viewer/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/side-panel.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/side-panel.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/side-panel.poster.jpg" alt="右侧工作台从远程文件树切换到代码 Diff，下方内置终端执行 git diff --stat" width="800" />
    </picture>
  </a>
</p>

### 模拟器与网页预览

在对话旁操作远程 **iOS 模拟器或 Android 模拟器**；也可以用内置浏览器或 [Lody Preview](https://lody.ai/zh/docs/preview/)（支持导入本地 Cookie）打开远程网页，点选元素并把批注发给 Agent。[文档 →](https://lody.ai/zh/docs/preview/)

<p>
  <a href="https://lody.ai/zh/docs/preview/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/landing/workflow/mobile-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/landing/workflow/mobile-zh-light.webp" />
      <img src="./site-docs/public/landing/workflow/mobile-zh.webp" alt="在 Lody 共享会话旁运行的交互式 iPhone 16 Pro 模拟器" width="800" />
    </picture>
  </a>
</p>

## 日常工作流

### 会话分组管理

把对话拖进自定义分组，暂时不急的设为 **稍后**，处理完的一键 **标记为已完成**，移出 **进行中**。[文档 →](https://lody.ai/zh/docs/session/)

<p>
  <a href="https://lody.ai/zh/docs/session/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-status-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-status-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-status-zh.webp" alt="状态视图侧边栏展示已置顶、Release v2.4 自定义分组、进行中、稍后与已完成分组，以及右键稍后提醒与标记为已完成菜单" width="800" />
    </picture>
  </a>
</p>

### 从任意消息 Fork 或复制上下文

在任意消息处 **Fork** 到新标签页或独立 Git 工作树，不影响原对话就能尝试另一套方案；也可一键把完整上下文复制为 Markdown。[文档 →](https://lody.ai/zh/docs/session/)

<p>
  <a href="https://lody.ai/zh/docs/session/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/fork-share.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/fork-share.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/fork-share.poster.jpg" alt="从单条消息打开 Fork 菜单，分支到新标签页或独立 Git 工作树并复制 Markdown 上下文" width="800" />
    </picture>
  </a>
</p>

### GenUI 原生控件

Agent 可在桌面端和移动端原生渲染 [GenUI](https://lody.ai/zh/docs/genui/) 控件：滑块、表格、可视化组件，直接在对话里交互。[文档 →](https://lody.ai/zh/docs/genui/)

<p>
  <a href="https://lody.ai/zh/docs/genui/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/genui-zh.poster.jpg" />
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-demos/genui-zh.webp" type="image/webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-demos/genui-zh-light.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/genui-zh.poster.jpg" alt="在 Lody 对话里原生渲染并交互的 GenUI 费用估算滑块控件" width="720" />
    </picture>
  </a>
</p>

### 定时发送与循环任务

在输入框写好消息，直接设为[定时发送](https://lody.ai/zh/docs/scheduled-tasks/)，打开 **重复** 就能按计划循环执行。[文档 →](https://lody.ai/zh/docs/scheduled-tasks/)

<p>
  <a href="https://lody.ai/zh/docs/scheduled-tasks/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-schedule-send-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-schedule-send-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-schedule-send-zh.webp" alt="在 Lody 输入框直接打开定时发送弹窗，通过时间滑块与重复开关把任意新消息排成循环定时任务" width="800" />
    </picture>
  </a>
</p>

### 内置 Lody MCP

接入 Lody 的每个 Agent 都会自动获得 **Lody 内置 MCP**，同时支持 15 个一键 OAuth 接入的 [MCP 集成](https://lody.ai/zh/docs/mcp/)（Linear、Sentry、Notion、Supabase、Figma 或任意自定义 `stdio` / HTTP 服务器），并可按单轮对话灵活开关：

- **编排其他 Agent：** 启动子会话、实时引导运行中的对话、读取历史记录、批量查询状态，全部在对话内完成。
- **按计划自动执行：** 创建循环定时任务和条件触发的自动化流程，无需人工干预。
- **控制工作区：** 读写 **Today** 笔记、管理 `@Role` 预设、启动 iOS / Android 模拟器与网页预览、配置 MCP 服务器。

[文档 →](https://lody.ai/zh/docs/mcp/)

<p>
  <a href="https://lody.ai/zh/docs/mcp/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/landing/workflow/mcp-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/landing/workflow/mcp-zh-light.webp" />
      <img src="./site-docs/public/landing/workflow/mcp-zh.webp" alt="Lody 一键 OAuth 接入 Linear、Sentry、Notion、Supabase 等 MCP 服务器" width="800" />
    </picture>
  </a>
</p>

## Lody CLI

`lody` CLI 在后台运行 **Daemon**，把任意机器接入工作区；同时为 CI、脚本和 **Personal Agent**（GrokBot、Muse、Dot）提供调度、引导和监控 Lody 内 Coding Agent 的完整能力。[CLI 文档 →](https://lody.ai/zh/docs/cli/) · [Lody Skills →](https://lody.ai/zh/docs/lody-skills/)

```bash
# 登录、启动后台 Daemon 并注册当前仓库
lody login                                # 交互式登录（无浏览器环境使用 --auth <cli-token>）
lody daemon start                         # 启动后台守护进程（支持 status | logs | restart | stop | upgrade）
lody project add .

# 派发、引导并监控 Agent
lody session create --workspace my-team --agent-role reviewer \
  --repo owner/repo --wait "审查 PR #142 的回归风险"
lody session chat <sessionId> --steer "先看 token 刷新的竞态"
lody session observe <sessionId> --jsonl --follow
lody session history <sessionId> --limit 20

# 管理 Today、定时任务、自动化与工作区资源
lody today add --todo "验证 v2.4 OAuth 代理修复"
lody schedule list                        # create | edit | pause | resume | run
lody automation list                      # register | run | cancel 条件触发任务
lody machine list && lody agent-role list

# 无需 Electron，直接在浏览器打开本地工作区（需先构建 @lody/local-web）
lody web                                  # 启动本地回环桥接服务（默认 http://127.0.0.1:3456）
```

> 想直接用浏览器替代 Electron 运行开源本地工作区？在本仓库运行 `pnpm start:web`，详见 [`apps/local-web/README.zh-CN.md`](./apps/local-web/README.zh-CN.md)。

**让 GrokBot、Muse、Dot 等 Personal Agent 操作 Lody：** 安装官方 [`lody-cli` skill](https://lody.ai/zh/docs/lody-skills/)，外部 Agent 即可发现你的工作区、机器与 `@Role` 预设，并稳定地编排任务：

```bash
npx skills add LodyAI/skills --skill lody-cli -g
```

## 加入社区

欢迎加入 Lody 中文用户群，与团队和其他用户交流使用心得、反馈问题、了解新功能。

<p align="center">
  <img src="./packages/components/src/assets/community-feishu-qr.png" alt="Lody 飞书用户群二维码" width="220" />
</p>
<p align="center">
  用飞书扫描上方二维码即可加入群聊，也可加入 <a href="https://discord.gg/E8mZtMu38s">Discord</a> 或关注 <a href="https://x.com/lody_ai">X</a>。
</p>

---

<p align="center">
  <a href="https://lody.ai/zh/price/">价格方案</a>
  ·
  <a href="https://lody.ai/zh/privacy/">隐私政策</a>
  ·
  <a href="https://lody.ai/zh/llms.txt">llms.txt</a>
  ·
  <a href="./CONTRIBUTING.md">参与贡献</a>
  ·
  <a href="./SECURITY.md">安全政策</a>
  ·
  <a href="https://x.com/lody_ai">X</a>
  ·
  <a href="https://discord.gg/E8mZtMu38s">Discord</a>
</p>
