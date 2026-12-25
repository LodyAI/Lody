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
- **常用参数：** `--channel stable|next|nightly`、`--no-start`、`--no-modify-path`、`--replace`（PowerShell 对应 `-Channel`、`-NoStart`、`-NoModifyPath`、`-Replace`）。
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

<table>
  <tr>
    <td width="38%" valign="top">
      <h3>换个 Agent，不用从头来</h3>
      <p>遇到 5 小时限额，或想换个模型交叉复核？在同一个会话里保留上下文与未提交改动，直接在 Claude Code、Codex、Gemini、Kimi 或任意 ACP Agent 间切换；也支持一键开启「Claude 限额重置后自动续跑」。</p>
      <p><a href="https://lody.ai/zh/blog/guides/switch-claude-code-codex-antigravity/">查看完整指南 →</a></p>
    </td>
    <td width="62%" valign="top">

https://github.com/user-attachments/assets/32017453-5585-4a03-bd21-67f6749adb6a

</td>
  </tr>
  <tr>
    <td width="38%" valign="top">
      <h3>用 Today 每日大纲驱动 Agent</h3>
      <p>把正在运行的会话直接拖进 <a href="https://lody.ai/zh/docs/today-notes/">Today</a> 实时看状态，把带子项的待办一键转为新的 Agent 任务，再把 Today 固定在左侧分栏，随时在多个活跃会话间切换。</p>
      <p><a href="https://lody.ai/zh/docs/today-notes/">了解 Today 大纲 →</a></p>
    </td>
    <td width="62%" valign="top">

https://github.com/user-attachments/assets/be61d508-1e78-4bb9-b6c7-063f15bdcbe7

</td>
  </tr>
  <tr>
    <td width="38%" valign="top">
      <h3>Pull Requests 视图与自动交付</h3>
      <p>在专属 <a href="https://lody.ai/zh/docs/github/">Pull Requests</a> 视图里聚合多仓库 GitHub PR 与 GitLab MR，一眼看到 CI、Merge Queue 状态和关联会话并一键进入。开启 <a href="https://lody.ai/zh/docs/automations/">自动交付（Auto Delivery）</a> 后，即使关掉桌面端也会在后台自动修复失败 CI、解决冲突并完成合入，支持公司内网自建 GitLab。</p>
      <p><a href="https://lody.ai/zh/docs/automations/">了解自动交付 →</a></p>
    </td>
    <td width="62%" valign="top">

https://github.com/user-attachments/assets/cd00ddbe-74f2-4263-b854-723bb5c717be

</td>
  </tr>
  <tr>
    <td width="38%" valign="top">
      <h3>右侧工作台：远程文件、改动与终端</h3>
      <p>不用切出对话，直接在右侧查看远端机器的分支与未提交 Diff、浏览项目文件树，并随时拉起内置终端调试命令。</p>
      <p><a href="https://lody.ai/zh/docs/diff-viewer/">工作区工具 →</a></p>
    </td>
    <td width="62%" valign="top">

https://github.com/user-attachments/assets/2e71bfb1-a666-4403-9d4d-35915138a79f

</td>
  </tr>
  <tr>
    <td width="38%" valign="top">
      <h3>对话旁预览网页与手机模拟器</h3>
      <p>在对话旁直接操作远端机器上的 <b>iOS 模拟器或 Android 模拟器</b>；也可以用内置浏览器 / <a href="https://lody.ai/zh/docs/preview/">Lody Preview</a>（支持导入本地 Cookie）直接在远端网页上点选元素写批注给 Agent 改。</p>
      <p><a href="https://lody.ai/zh/docs/preview/">网页预览与模拟器 →</a></p>
    </td>
    <td width="62%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/landing/workflow/mobile-zh.webp" />
        <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/landing/workflow/mobile-zh-light.webp" />
        <img src="./site-docs/public/landing/workflow/mobile-zh.webp" alt="在 Lody 共享会话旁运行的交互式 iPhone 16 Pro 模拟器" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="38%" valign="top">
      <h3>多 Agent <code>@Role</code> 编排与内置 MCP</h3>
      <p>把机器、Agent、模型、权限和指令存成 <a href="https://lody.ai/zh/docs/agent-roles/"><code>@Role</code></a> 角色预设，让一个协调者跨机器在独立 Git 工作树里派活与交叉审查。借助 <b>Lody 内置 MCP</b>，Agent 可以直接操作 Lody 自身的大部分能力——创建/打断子会话、查历史、读写 Today、管定时任务、拉起模拟器预览、配置 MCP。</p>
      <p><a href="https://lody.ai/zh/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/">多 Agent 编排指南 →</a></p>
    </td>
    <td width="62%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/landing/workflow/mcp-zh.webp" />
        <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/landing/workflow/mcp-zh-light.webp" />
        <img src="./site-docs/public/landing/workflow/mcp-zh.webp" alt="Lody MCP 集成与多 Agent 编排能力" width="100%" />
      </picture>
    </td>
  </tr>
</table>

## 日常高频体验

<table>
  <tr>
    <td width="50%" valign="top">

https://github.com/user-attachments/assets/f583545e-3a33-44ef-a0af-05cf1e8e7fa4

<b>状态视图、自定义分组与 Settle / Snooze</b><br />
在自定义分组间丝滑拖拽对话，把暂时不急的任务 <b>Snooze（稍后提醒）</b>，或把已完结的会话一键 <b>Settle</b> 收离焦点区。

</td>
    <td width="50%" valign="top">

https://github.com/user-attachments/assets/58d4e68e-b81d-41d6-b3a0-a53ed4c7d573

<b>Fork、实时共享与复制上下文</b><br />
在任意消息处 <b>Fork</b> 到新标签页或独立工作树探索另一方案，把运行中的会话设为团队只读或可编辑实时共享（含原生 <a href="https://lody.ai/zh/docs/mobile/">iOS 与 Android</a>），或一键复制完整 Markdown 上下文。

</td>
  </tr>
  <tr>
    <td width="50%" valign="top">

https://github.com/user-attachments/assets/4f34c890-279e-4a04-bb99-151437969451

<b>GenUI 原生交互控件</b><br />
Agent 可以在桌面端和移动端原生渲染 <a href="https://lody.ai/zh/docs/genui/">GenUI</a> 控件——滑块、表格与可视化组件，直接在对话里操作。

</td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-schedules-dark.webp" />
        <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-schedules-light.webp" />
        <img src="./site-docs/public/_docs-assets/readme-schedules-dark.webp" alt="Lody Schedules 定时任务界面，跨 Codex、Claude Code 与 Devin CLI 定期运行巡检" width="100%" />
      </picture>
      <br />
      <b>CLI、Agent Skills 与定时任务</b><br />
      在终端或 CI 里用 <a href="https://lody.ai/zh/docs/cli/"><code>lody session create --wait</code></a> 派发任务，安装 <code>npx skills add LodyAI/skills --skill lody-cli -g</code> 让外部 Agent 或机器人调度 Lody，或配置跨 Agent 的 <a href="https://lody.ai/zh/docs/scheduled-tasks/">定时任务（Schedules）</a>。
    </td>
  </tr>
</table>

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
