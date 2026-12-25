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
  Claude Code、Codex 等 Agent 跑在你自己的机器上，桌面、手机、网页随时接着做，队友也能实时加入。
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

- **同一个会话，一起做：** 队友可以直接打开你机器上正在运行的会话，接着发指令。
- **所有设备，连在一起：** 一条命令接入电脑或服务器，原生 iOS 和 Android 客户端随身带着走。
- **不同 Agent，不同机器：** 对话中途随时换 Agent，也能让一个 Agent 把任务分派给其他机器上的 Agent。
- **边聊边试：** 在对话旁直接操作远程 iOS 或 Android 模拟器，或在实时网页上点选批注。

## 快速开始

1. **安装并登录：** 前往 [lody.ai/zh/download](https://lody.ai/zh/download/) 下载桌面端（macOS 也可以用 `brew install --cask lody` 安装）并登录。再装上原生 [iOS](https://apps.apple.com/cn/app/lody/id6761373528) 或 [Android](https://play.google.com/store/apps/details?id=ai.lody.android) 客户端并登录同一工作区，离开电脑也能接着做。
2. **连接一个 Agent：** 打开 **设置 → AI Providers**，添加并登录 Claude Code、Codex 或其他[支持的 Agent](https://lody.ai/zh/docs/ai-providers/)。
3. **打开项目就能开跑：** 选一个本地文件夹（或在任意目录运行 `lody app .`），发出第一条消息即可开始。已经在用 Claude Code 或 Codex？仓库里的 `CLAUDE.md`、`AGENTS.md`、skills 和原有终端命令全部不受影响，还能直接导入本地历史会话。
4. **接入远程服务器或云主机（可选）：**

macOS / Linux：

```bash
curl -fsSL 'https://api.lody.ai/install.sh' | sh -s -- --channel 'stable'
```

Windows（PowerShell）：

```powershell
& ([scriptblock]::Create((irm 'https://api.lody.ai/install.ps1'))) -Channel 'stable'
```

<details>
<summary>先审后跑、安装参数、npm 与 CLI 用法</summary>

- **先审后跑：** 先运行 `curl -fsSL 'https://api.lody.ai/install.sh' | less` 检查脚本内容。安装脚本会下载经过 SHA-256 校验、内置 Node.js 的运行时（无需预装 Node），随后登录并启动 daemon。
- **常用参数：** `--channel stable|nightly`、`--no-start`、`--no-modify-path`、`--replace`（PowerShell 对应 `-Channel`、`-NoStart`、`-NoModifyPath`、`-Replace`）。
- **无浏览器环境：** 安装脚本会打印登录链接；也可以在 App 里选择 **添加机器 → 命令行**，复制带一次性配对令牌的命令。
- **更新与 npm：** macOS 和 Linux 支持远程更新 daemon，Windows 重新运行安装脚本即可。也可以用 `npm install -g lody` 或 `npx lody`，但需要手动更新。
- **在终端、脚本或其他 Agent 里调用**（完整 [CLI 文档](https://lody.ai/zh/docs/cli/)）：

```bash
lody session create --workspace my-team --agent-role reviewer \
  --repo owner/repo --wait "审查 PR #142 的回归风险"

lody session chat <会话ID> --steer "先看 token 刷新的竞态"

# 让外部 Agent 或聊天机器人直接给 Lody 派活
npx skills add LodyAI/skills --skill lody-cli -g
```

</details>

## 看看实际效果

### 换个 Agent，不用从头来

遇到 5 小时限额，或想换个模型交叉复核？在同一个会话里保留上下文与未提交改动，直接在 Claude Code、Codex、Gemini、Kimi 或任意 ACP Agent 间切换；也支持一键开启「Claude 限额重置后自动续跑」。[查看完整指南 →](https://lody.ai/zh/blog/guides/switch-claude-code-codex-antigravity/)

<p>
  <a href="https://lody.ai/zh/blog/guides/switch-claude-code-codex-antigravity/">
    <picture>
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
      <source srcset="./site-docs/public/_docs-assets/readme-demos/today-workflow.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/today-workflow.poster.jpg" alt="将会话拖入 Today 每日大纲、把大纲条目一键转为 Agent 任务并将 Today 置顶分栏" width="800" />
    </picture>
  </a>
</p>

### Pull Requests 视图与自动交付

在专属 [Pull Requests](https://lody.ai/zh/docs/github/) 视图里聚合多仓库 GitHub PR 与 GitLab MR，一眼看到 CI、Merge Queue 状态和关联会话并一键进入。开启 [自动交付（Auto Delivery）](https://lody.ai/zh/docs/automations/) 后，即使关掉桌面端也会在后台自动修复失败 CI、解决冲突并完成合入，支持公司内网自建 GitLab。[了解自动交付 →](https://lody.ai/zh/docs/automations/)

<p>
  <a href="https://lody.ai/zh/docs/automations/">
    <picture>
      <source srcset="./site-docs/public/_docs-assets/readme-demos/prs-delivery.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/prs-delivery.poster.jpg" alt="Pull Requests 视图聚合多仓库 GitHub PR、CI 状态、Merge Queue 与自动交付" width="800" />
    </picture>
  </a>
</p>

### 右侧工作台：远程文件、改动与终端

不用切出对话，直接在右侧查看远端机器的分支与未提交 Diff、浏览项目文件树，并随时拉起内置终端调试命令。[工作区工具 →](https://lody.ai/zh/docs/diff-viewer/)

<p>
  <a href="https://lody.ai/zh/docs/diff-viewer/">
    <picture>
      <source srcset="./site-docs/public/_docs-assets/readme-demos/side-panel.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/side-panel.poster.jpg" alt="右侧工作台无缝切换代码 Diff、远程文件树与内置终端" width="800" />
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

### 多 Agent `@Role` 协作与编排

把机器、Agent、模型、权限和指令存成可复用的 [`@Role`](https://lody.ai/zh/docs/agent-roles/) 角色预设；在对话里直接 `@` 提及，就能让一个协调者跨机器、在独立 Git 工作树里并行派活并交叉审查。[多 Agent 编排指南 →](https://lody.ai/zh/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/)

<p>
  <a href="https://lody.ai/zh/docs/agent-roles/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-agent-roles-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-agent-roles-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-agent-roles-zh.webp" alt="协调者会话通过 Agent Role 预设向 Codex 的 @reviewer 与 Claude Code 的 @ios-fixer 并行派发独立工作树任务" width="800" />
    </picture>
  </a>
</p>

### 内置 Lody MCP 与生态集成

借助 **Lody 内置 MCP**，Agent 可以直接操作 Lody 自身的大部分能力——创建和引导子会话、查历史、读写 Today、管定时任务、拉起模拟器预览、配置 MCP；同时支持一键 OAuth 接入 Linear、Sentry、Notion、Supabase 或任意自定义 [MCP 服务器](https://lody.ai/zh/docs/mcp/)，并按单轮对话灵活开关。[MCP 文档 →](https://lody.ai/zh/docs/mcp/)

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

### 状态视图、自定义分组与 Settle / Snooze

在自定义分组间丝滑拖拽对话，把暂时不急的任务 **Snooze（稍后提醒）**，或把已完结的会话一键 **Settle** 收离焦点区。[会话管理文档 →](https://lody.ai/zh/docs/session/)

<p>
  <a href="https://lody.ai/zh/docs/session/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-status-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-status-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-status-zh.webp" alt="状态视图示意图：已置顶对话、Release v2.4 自定义分组、进行中、稍后提醒（Snooze）与一键标记已完成（Settle）" width="800" />
    </picture>
  </a>
</p>

### Fork、实时共享与复制上下文

在任意消息处 **Fork** 到新标签页或独立工作树探索另一方案，把运行中的会话设为团队只读或可编辑实时共享（含原生 [iOS 与 Android](https://lody.ai/zh/docs/mobile/)），或一键复制完整 Markdown 上下文。[团队共享文档 →](https://lody.ai/zh/docs/team/)

<p>
  <a href="https://lody.ai/zh/docs/team/">
    <picture>
      <source srcset="./site-docs/public/_docs-assets/readme-demos/fork-share.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/fork-share.poster.jpg" alt="从单条消息 Fork 到新标签页或独立 Git 工作树，并实时共享会话给队友" width="800" />
    </picture>
  </a>
</p>

### GenUI 原生交互控件

Agent 可以在桌面端和移动端原生渲染 [GenUI](https://lody.ai/zh/docs/genui/) 控件——滑块、表格与可视化组件，直接在对话里操作。[了解 GenUI →](https://lody.ai/zh/docs/genui/)

<p>
  <a href="https://lody.ai/zh/docs/genui/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-demos/genui-zh.webp" type="image/webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-demos/genui-zh-light.webp" type="image/webp" />
      <img src="./site-docs/public/_docs-assets/readme-demos/genui-zh.poster.jpg" alt="在 Lody 对话里原生渲染并交互的 GenUI 费用估算滑块控件" width="720" />
    </picture>
  </a>
</p>

### 任意消息定时发送、定时任务与 CLI

不需要单独建配置页——在输入框里写好任何一条新消息，就能直接设为[定时发送](https://lody.ai/zh/docs/scheduled-tasks/)，打开 **重复** 即可变成后台循环运行的定时任务。也支持在终端或 CI 里用 [`lody session create --wait`](https://lody.ai/zh/docs/cli/) 派发任务，或安装 `npx skills add LodyAI/skills --skill lody-cli -g` 让外部 Agent 与机器人直接调度 Lody。[定时任务与 CLI 文档 →](https://lody.ai/zh/docs/scheduled-tasks/)

<p>
  <a href="https://lody.ai/zh/docs/scheduled-tasks/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-schedule-send-zh.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-schedule-send-zh-light.webp" />
      <img src="./site-docs/public/_docs-assets/readme-schedule-send-zh.webp" alt="在 Lody 输入框直接打开定时发送弹窗，通过时间滑块与重复开关把任意新消息排成循环定时任务" width="800" />
    </picture>
  </a>
</p>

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
