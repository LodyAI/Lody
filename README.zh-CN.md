<p align="center">
  <a href="https://lody.ai/zh/">
    <img src="./site-docs/public/landing/icon-transparent.png" alt="Lody" width="84" />
  </a>
</p>

<h1 align="center">Lody</h1>

<p align="center">
  <b>一个工作区，连接你的所有 Coding Agent</b>
</p>

<p align="center">
  开源工作区：让 Claude Code、Codex 等 Agent 跑在你自己的机器上，桌面、手机、网页随时接着做，队友也能实时加入。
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
    <img src="./site-docs/public/_docs-assets/readme-hero-zh.webp" alt="Lody 桌面端与原生 iPhone 同步显示同一个实时会话：林沐和陈夏正在协作调整水波光效" width="100%" />
  </picture>
</p>

- **同一个会话，一起做：** 默认私密，也可按需共享给指定队友、整个团队或公开发布链接。
- **所有设备，连在一起：** 一条命令接入电脑或服务器，原生 iOS 和 Android 客户端随身带着走。
- **不同 Agent，不同机器：** 对话中途随时换 Agent，也能用 `@Role` 让一个 Agent 给其他 Agent 派活。
- **边聊边试：** 在对话旁直接操作远程 iOS 或 Android 模拟器，或在实时网页上点选批注。

## 快速开始

1. **安装并登录：** 前往 [lody.ai/zh/download](https://lody.ai/zh/download/) 下载桌面端（macOS 也可以用 `brew install --cask lody` 安装）并登录。再装上原生 [iOS](https://apps.apple.com/cn/app/lody/id6761373528) 或 [Android](https://play.google.com/store/apps/details?id=ai.lody.android) 客户端并登录同一工作区，离开电脑也能接着做。
2. **连接一个 Agent：** 打开 **设置 → AI Providers**，添加并登录 Claude Code、Codex 或其他[支持的 Agent](https://lody.ai/zh/docs/ai-providers/)。
3. **打开项目就能开跑：** 选择本地文件夹或 GitHub / GitLab 仓库，发出第一条消息即可开始。已经在用 Claude Code 或 Codex？仓库里的 `CLAUDE.md`、`AGENTS.md`、skills 和原有终端命令全部不受影响，还能直接导入本地历史会话。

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
<summary>先审后跑、安装参数与 npm</summary>

- **先审后跑：** 先运行 `curl -fsSL https://api.lody.ai/install.sh | less` 检查脚本内容。安装脚本会下载经过 SHA-256 校验、内置 Node.js 的运行时（无需预装 Node），随后登录并启动 daemon。
- **常用参数：** `--channel stable|nightly`、`--no-start`、`--no-modify-path`、`--replace`（PowerShell 对应 `-Channel`、`-NoStart`、`-NoModifyPath`、`-Replace`）。
- **无浏览器环境：** 安装脚本会打印登录链接；也可以在 App 里选择 **添加机器 → 命令行**，复制带一次性配对令牌的命令。
- **更新与 npm：** macOS 和 Linux 支持通过 `lody upgrade` 远程更新 daemon，Windows 重新运行安装脚本即可。也可以用 `npm install -g lody` 或 `npx lody`，但需要手动更新。

</details>

## 看看实际效果

### 按需共享会话，工作交接与 Review 更顺手

在左侧 **全部任务** 里可以直接看到不同队友的头像与实时状态；每个会话都可灵活控制可见范围——默认保持 **私密**，通过 **添加成员** 精准分享给需要交接或 Review 的队友，在团队工作区设为 **团队只读 / 团队可编辑**，或点击 **发布到网页** 生成公开只读链接让所有人查看。[团队共享文档 →](https://lody.ai/zh/docs/team/)

<p>
  <a href="https://lody.ai/zh/docs/team/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-team-sharing-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-team-sharing-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-team-sharing-zh.webp" alt="左侧全部任务列表展示多位队友头像，右侧团队访问弹窗展示私密、团队只读、添加指定成员以及发布到网页等共享模式" width="800" />
    </picture>
  </a>
</p>

### 换个 Agent，不用从头来

遇到 5 小时限额，或想换个模型交叉复核？在同一个会话里保留上下文与未提交改动，直接在 Claude Code、Codex、Antigravity、Kimi 或任意 ACP Agent 间切换；也支持一键开启「Claude 限额重置后自动续跑」。[查看完整指南 →](https://lody.ai/zh/blog/guides/switch-claude-code-codex-antigravity/)

<p>
  <a href="https://lody.ai/zh/blog/guides/switch-claude-code-codex-antigravity/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/switch-agents.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/switch-agents.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/switch-agents.poster.jpg" alt="在同一个会话里从 Claude Code 切换到 Codex，保留上下文与未提交改动" width="800" />
    </picture>
  </a>
</p>

### 用 Today 每日大纲驱动 Agent

把正在运行的会话直接拖进 [Today](https://lody.ai/zh/docs/today-notes/) 实时看状态，把带子项的待办一键转为新的 Agent 任务，再把 Today 固定在左侧分栏，随时在多个活跃会话间切换。[了解 Today 大纲 →](https://lody.ai/zh/docs/today-notes/)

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

在专属 [Pull Requests](https://lody.ai/zh/docs/github/) 视图里聚合多仓库 GitHub PR 与 GitLab MR，一眼看到 CI、Merge Queue 状态和关联会话并一键进入。开启 [自动交付（Auto Delivery）](https://lody.ai/zh/docs/automations/) 后，遇到失败 CI 或冲突时会自动修复并推进合入，同样支持公司内网自建 GitLab。[了解自动交付 →](https://lody.ai/zh/docs/automations/)

<p>
  <a href="https://lody.ai/zh/docs/automations/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/prs-delivery.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/prs-delivery.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/prs-delivery.poster.jpg" alt="Pull Requests 视图聚合多仓库 GitHub PR、CI 状态、Merge Queue 与关联会话" width="800" />
    </picture>
  </a>
</p>

### 在对话旁查看远程文件、Diff 与终端

不用切出对话，直接在右侧浏览远程项目文件树、查看分支与未提交 Diff，并在内置终端里执行命令验证改动。[工作区工具 →](https://lody.ai/zh/docs/diff-viewer/)

<p>
  <a href="https://lody.ai/zh/docs/diff-viewer/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/side-panel.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/side-panel.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/side-panel.poster.jpg" alt="右侧工作台从远程文件树切换到代码 Diff，下方内置终端执行 git diff --stat" width="800" />
    </picture>
  </a>
</p>

### 对话旁预览网页与手机模拟器

在对话旁直接操作远端机器上的 **iOS 模拟器或 Android 模拟器**；也可以用内置浏览器 / [Lody Preview](https://lody.ai/zh/docs/preview/)（支持导入本地 Cookie）直接在远端网页上点选元素写批注给 Agent 改。[网页预览与模拟器 →](https://lody.ai/zh/docs/preview/)

<p>
  <a href="https://lody.ai/zh/docs/preview/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/landing/workflow/mobile-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/landing/workflow/mobile-zh-light.webp" />
      <img src="./site-docs/public/landing/workflow/mobile-zh.webp" alt="在 Lody 共享会话旁运行的交互式 iPhone 16 Pro 模拟器" width="800" />
    </picture>
  </a>
</p>

### 用 `@Role` 让一个 Agent 编排其他 Agent

把机器、Agent Harness、模型、权限和指令存成可复用的 [`@Role`](https://lody.ai/zh/docs/agent-roles/) 角色预设；让一个协调者在独立 Git 工作树里向不同 Agent Harness 与操作系统（macOS、Linux、Windows）并行派发子会话，完成后自动汇总结果（本地项目限定同机，GitHub / GitLab 仓库支持跨机器派发）。[多 Agent 编排指南 →](https://lody.ai/zh/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/)

<p>
  <a href="https://lody.ai/zh/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-orchestrate-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-orchestrate-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-orchestrate-zh.webp" alt="在 Lody 中使用 @iOS-Triage 并在左侧边栏树状展开 10 个并行子会话，跨 Codex、Antigravity、Claude Code、Pi、Kimi Code 与 @iOS-Triage 批量排查 Issue" width="800" />
    </picture>
  </a>
</p>

### 让 Agent 通过内置 Lody MCP 直接操作 Lody

接入 Lody 的每一个 Agent 都会自动获得 **Lody 内置 MCP**，同时支持 15 个一键 OAuth [MCP 集成](https://lody.ai/zh/docs/mcp/)（Linear、Sentry、Notion、Supabase、Figma 或任意自定义 `stdio` / HTTP 服务器）并按单轮对话灵活开关：

- **控制对话与编排其他 Agent：** 创建或批量派发子会话（`lody_session_create`）、追问或实时引导运行中的会话（`lody_session_chat`）、读取历史记录（`lody_session_history`）、批量查询状态（`lody_session_status_many`）、管理排队输入、重命名/归档或中止任务。
- **管理定时任务与自动化：** 创建、编辑、暂停或手动触发循环定时任务（`lody_schedule`），以及注册条件触发的自动化流程（`lody_automation`）。
- **操作工作区内的各类能力：** 读写 **Today** 每日笔记（`lody_today` / `lody_today_edit`）、管理 `@Role` 角色预设（`lody_agent_role`）、拉起 iOS / Android 模拟器与网页预览（`lody_simulator_preview`）、查询和配置 MCP 服务器（`lody_mcp_configure`）。

[MCP 文档 →](https://lody.ai/zh/docs/mcp/)

<p>
  <a href="https://lody.ai/zh/docs/mcp/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/landing/workflow/mcp-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/landing/workflow/mcp-zh-light.webp" />
      <img src="./site-docs/public/landing/workflow/mcp-zh.webp" alt="Lody 一键 OAuth 接入 Linear、Sentry、Notion、Supabase 等 MCP 服务器" width="800" />
    </picture>
  </a>
</p>

## 日常高频体验

### 在状态视图里梳理进行中的对话

把对话拖进自定义分组归类，把暂时不急的任务设为 **稍后** 到点再提醒，或把收尾的对话一键 **标记为已完成** 移出「进行中」。[会话管理文档 →](https://lody.ai/zh/docs/session/)

<p>
  <a href="https://lody.ai/zh/docs/session/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-status-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-status-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-status-zh.webp" alt="状态视图侧边栏展示已置顶、Release v2.4 自定义分组、进行中、稍后与已完成分组，以及右键稍后提醒与标记为已完成菜单" width="800" />
    </picture>
  </a>
</p>

### 从任意消息 Fork 或复制完整上下文

在任意一条消息处 **Fork** 到新标签页或独立 Git 工作树，不干扰原对话就能尝试另一套方案；也可以一键把完整对话上下文复制为 Markdown。[会话管理文档 →](https://lody.ai/zh/docs/session/)

<p>
  <a href="https://lody.ai/zh/docs/session/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="./site-docs/public/_docs-assets/readme-demos/fork-share.poster.jpg" />
      <source srcset="./site-docs/public/_docs-assets/readme-demos/fork-share.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/fork-share.poster.jpg" alt="从单条消息打开 Fork 菜单，分支到新标签页或独立 Git 工作树并复制 Markdown 上下文" width="800" />
    </picture>
  </a>
</p>

### 在对话里直接操作 GenUI 原生控件

Agent 可以在桌面端和移动端原生渲染 [GenUI](https://lody.ai/zh/docs/genui/) 控件——滑块、表格与可视化组件，直接在对话里交互。[了解 GenUI →](https://lody.ai/zh/docs/genui/)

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

### 任意消息定时发送，或一键变成循环定时任务

不需要单独建配置页——在输入框里写好任何一条新消息，就能直接设为[定时发送](https://lody.ai/zh/docs/scheduled-tasks/)，打开 **重复** 即可按计划循环运行。[定时任务文档 →](https://lody.ai/zh/docs/scheduled-tasks/)

<p>
  <a href="https://lody.ai/zh/docs/scheduled-tasks/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-schedule-send-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-schedule-send-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-schedule-send-zh.webp" alt="在 Lody 输入框直接打开定时发送弹窗，通过时间滑块与重复开关把任意新消息排成循环定时任务" width="800" />
    </picture>
  </a>
</p>

## 用 Lody CLI 连接后台守护进程与外部 Agent

`lody` CLI 既可以在后台开启 **Daemon** 把任意机器接入工作区，也提供完整的可脚本化控制能力——方便接入外部系统与 CI，或者让 **GrokBot**、**Muse**、**Dot** 等 Personal Agent 直接通过 Lody CLI 调度、引导和监控 Lody 内的其他 Coding Agent。[CLI 文档 →](https://lody.ai/zh/docs/cli/) · [Lody Skills →](https://lody.ai/zh/docs/lody-skills/)

```bash
# 登录、启动后台 Daemon 并注册当前仓库
lody login                                # 交互式登录（无浏览器环境使用 --auth <cli-token>）
lody daemon start                         # 启动后台守护进程（支持 status | logs | restart | stop | upgrade）
lody project add .

# 从终端、CI 或外部机器人派发、引导并监控 Lody 内的 Agent
lody session create --workspace my-team --agent-role reviewer \
  --repo owner/repo --wait "审查 PR #142 的回归风险"
lody session chat <sessionId> --steer "先看 token 刷新的竞态"
lody session observe <sessionId> --jsonl --follow
lody session history <sessionId> --limit 20

# 管理 Today 每日笔记、定时任务、自动化与工作区资源
lody today add --todo "验证 v2.4 OAuth 代理修复"
lody schedule list                        # create | edit | pause | resume | run
lody automation list                      # register | run | cancel 条件触发任务
lody machine list && lody agent-role list
```

**让 GrokBot、Muse、Dot 等 Personal Agent 直接操作 Lody：** 安装官方 [`lody-cli` skill](https://lody.ai/zh/docs/lody-skills/)，外部 Agent 即可自动发现你的工作区、机器与 `@Role` 预设，并通过 CLI 稳定编排 Lody 内的其他 Agent：

```bash
npx skills add LodyAI/skills --skill lody-cli -g
```

## 加入社区

欢迎加入 Lody 中文用户群，和团队及其他用户交流使用心得、反馈问题、了解新功能。

<p align="center">
  <img src="./packages/components/src/assets/community-feishu-qr.png" alt="Lody 飞书用户群二维码" width="220" />
</p>
<p align="center">
  用飞书扫描上方二维码即可加入群聊，也可以加入 <a href="https://discord.gg/E8mZtMu38s">Discord</a> 或关注 <a href="https://x.com/lody_ai">X</a>。
</p>

---

<p align="center">
  <a href="https://lody.ai/zh/price/">价格方案</a>
  ·
  <a href="https://lody.ai/zh/privacy/">隐私政策</a>
  ·
  <a href="./CONTRIBUTING.md">参与贡献</a>
  ·
  <a href="./SECURITY.md">安全政策</a>
  ·
  <a href="https://x.com/lody_ai">X</a>
  ·
  <a href="https://discord.gg/E8mZtMu38s">Discord</a>
</p>
