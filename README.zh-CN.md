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

### 队友接力同一个会话，手机随时接着做

直接共享你机器上正在运行的会话，不用发截图或静态快照：可按需设为**团队只读**（同事能查看并在自己的会话里 `@` 引用）或**团队可编辑**（直接进来查看 Diff 并接着发指令），而你的机器会继续在后台运行。个人电脑默认私有、未共享的本地目录依然不可见，团队也可以准备一台专用共享机器；在原生 [iOS 和 Android](https://lody.ai/zh/docs/mobile/) 客户端里，同样可以查看 Diff、切换 Agent、批准权限请求。详见[团队工作空间](https://lody.ai/zh/docs/team/)。

<!-- Video demo: mobile-team-handoff -->

### 让一个 Agent 跨机器分派任务

把机器、Agent、模型、权限和默认指令存成可复用的 `@Role` 角色预设，让一个协调者 Agent 跨多台机器在独立 Git 工作树里分工协作：比如让 `@fixer` 复现并修复问题，再让只读权限的 `@reviewer` 审查改动并打回 P0/P1 意见，最后汇总给你决定合并。[观看多 Agent 编排演示](https://lody.ai/zh/blog/guides/how-to-orchestrate-any-coding-agent-in-lody/)。

<!-- Video demo: orchestrate-agents -->

### 换个 Agent，不用从头来

遇到 5 小时限额，或想换个模型复核？在同一个会话里保留未提交改动，直接切换到其他 Agent；也可以在同一个工作树上开子对话原地交叉审查，或一键开启「Claude 限额重置后自动续跑」。[观看 27 秒切换演示](https://lody.ai/zh/blog/guides/switch-claude-code-codex-antigravity/)。

<!-- Video demo: switch-agents -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-switch-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-switch-light.webp" />
    <img src="./site-docs/public/_docs-assets/readme-switch-dark.webp" alt="在 Lody 会话中途从 Claude Code 切换到 Codex，并在右侧同步查看新生成的测试文件 Diff" width="100%" />
  </picture>
</p>

### 在对话旁预览网页和手机模拟器

在对话旁直接操作远端机器上的 **iOS 模拟器或 Android 模拟器**，检查真实布局；也可以在 [Lody Preview](https://lody.ai/zh/docs/preview/) 中导入本地浏览器 Cookie，直接在远端网页上点选元素、写下批注。

<!-- Video demo: preview-simulator-delivery -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/landing/workflow/mobile-zh.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/landing/workflow/mobile-zh-light.webp" />
    <img src="./site-docs/public/landing/workflow/mobile-zh.webp" alt="在 Lody 共享会话旁运行的交互式 iPhone 16 Pro 模拟器" width="100%" />
  </picture>
</p>

**还有这些：**

- **[GenUI](https://lody.ai/zh/docs/genui/)：** Agent 可以在桌面端和移动端原生渲染可交互控件。
- **[自动交付（Auto Delivery）与内网 GitLab](https://lody.ai/zh/docs/automations/)：** 即使关掉桌面 App，也会在后台持续跟进 GitHub Merge Queue 和 GitLab MR，自动修复失败的 CI 和合并冲突；公司内网自建 GitLab 由本机直连，无需暴露到公网。
- **[条件自动化与 Goal 模式](https://lody.ai/zh/docs/automations/)：** 可监听外部条件（如等预发 `/health` 返回 200 再跑冒烟测试）、托管长耗时测试并在跑完后唤醒 Agent，或用 Goal 模式让长任务跨多轮持续推进直到全部通过。
- **[Today](https://lody.ai/zh/docs/today-notes/)：** 每日大纲笔记，支持实时 `@session` 引用，还能一键转为 Agent 任务。
- **[命令行与官方 Skill](https://lody.ai/zh/docs/cli/)：** 用 `lody session create --wait` / `--steer` 从脚本或 CI 派发角色任务，或安装 `npx skills add LodyAI/skills --skill lody-cli -g` 让其他 Agent 和聊天机器人直接调用 Lody。

<details>
<summary>界面预览：Today 每日大纲与定时任务（Schedules）</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-today-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-today-light.webp" />
    <img src="./site-docs/public/_docs-assets/readme-today-dark.webp" alt="Lody Today 每日大纲笔记，左侧展示实时会话列表，右侧管理待办与代码记录" width="100%" />
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site-docs/public/_docs-assets/readme-schedules-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./site-docs/public/_docs-assets/readme-schedules-light.webp" />
    <img src="./site-docs/public/_docs-assets/readme-schedules-dark.webp" alt="Lody Schedules 定时任务界面，跨 Codex、Claude Code 与 Devin CLI 定期运行巡检" width="100%" />
  </picture>
</p>

</details>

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
