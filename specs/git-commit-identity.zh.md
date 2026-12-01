# Git commit 身份

Status: draft
Translation: current

[English](git-commit-identity.md)

Lody 每轮依据请求者在当前工作区的个人配置和机器所有权选择 host Session 的 Git commit 身份。
Git commit 身份与 GitHub 的「Act as you」完全解耦：后者仅控制 GitHub API 操作
（PR、评论、合并和推送凭据），不再决定 commit 的 author/committer。

工作区里的每位成员都可以在 Workspace Flock 中保存自己独立的 Git commit 身份配置
（Key 为 `['gitId', userId]`，通过 Loro Streams 在纯本地、云端明文和 E2EE 加密工作区中同步）：

- **身份模式（`mode`）**：
  - `account`（默认）：使用请求者在 Lody 绑定的姓名与邮箱（当账户邮箱缺失或为占位邮箱时，自动使用已关联 GitHub 的 `<id>+<login>@users.noreply.github.com`）；
  - `github_noreply`：使用请求者的 GitHub 匿名提交邮箱 `<id>+<login>@users.noreply.github.com`；
  - `custom`：成员自行指定的 Git 姓名与邮箱。
- **在我的机器上覆盖 Git 配置（`overrideMyMachine`，默认 `false`）**：控制在请求者本人拥有的机器上，是否用上述 Lody 身份覆盖本机 Git 配置。

解析优先级：

- **在请求者自己的机器上**（`requesterUserId === machineOwnerUserId`）：
  - 当 `overrideMyMachine` 为 `false`（默认）：
    1. session workdir 所在仓库/worktree 自身的 Git 配置（排除 `<data dir>/repos/<repoId>/bare.git` 下 Lody 托管的共享裸仓库，避免被 agent 写入污染）；
    2. 本机其他原生 Git 配置（进程环境变量、`~/.gitconfig` / XDG 用户级配置、`includeIf` 条件包含）；
    3. 请求者配置的 Lody 身份（默认为其 Lody 账户姓名与邮箱）；
    4. 中性的 `LodyAI <agent@lody.ai>` 兜底。
  - 当 `overrideMyMachine` 为 `true`（始终覆盖）：
    1. 直接导出请求者配置的 Lody 身份（通过环境变量同时覆盖本机全局与仓库级 Git 配置）；
    2. 仅当所选 Lody 身份不可用时，回退到本机原生 Git 配置，再回退到 `LodyAI <agent@lody.ai>`。
- **在他人或团队共享机器上**（`requesterUserId !== machineOwnerUserId`）：
  - 绝不读取或继承目标机器上预置的任何 Git 身份。
  - 始终导出请求者配置的 Lody 身份（默认即其 Lody 账户），不可用时回退到 `LodyAI <agent@lody.ai>`。

只有 Lody 明确决定要接管身份时（覆盖、回退、非机器主人轮次，或替换共享裸仓库中不可信的仓库级配置），
才会导出 `GIT_AUTHOR_*` 与 `GIT_COMMITTER_*` 环境变量；其余情况下交给 Git 原生解析，
确保仓库配置、worktree 配置、`includeIf` 和用户级配置与直接执行 `git commit` 一致。

当机器主人未开启覆盖且本机已具备可用 Git 身份，或 `mode` 为 `custom` 时，跳过云端账户资料查询。
确需查询时，单次查询限时 3 秒，并配合短 TTL 缓存与失败复用旧缓存（stale-while-error），
绝不阻塞对话。纯本地模式下会过滤占位邮箱 `local@lody.local` 且不发起任何云端请求。

用户可在 **设置 → 偏好设置 → Git 提交身份** 或通过 `lody git-identity show|set|reset` 配置。
切换请求者或修改配置不会重启运行中的 ACP 进程或 sandbox；更改对新启动的会话或重启后的 Agent 生效。

## 证据

- 共享 Schema 与紧凑 WorkspaceFlock 行（`['gitId', userId]`）：
  `packages/shared/src/git-commit-identity.ts`、`packages/shared/src/workspace-flock.ts`
- 主机身份解析与有界查询：
  `apps/cli/src/session/git-identity.ts`、`apps/cli/src/session/git-identity-policy.ts`、
  `apps/cli/src/session/session-manager.ts`、`apps/cli/src/session/session-execution-service.ts`、
  `apps/cli/src/lib/workspace-git-identity-store.ts`
- CLI 与设置 UI：
  `apps/cli/src/commands/git-identity.ts`、
  `packages/components/src/components/settings/git-commit-identity-setting.tsx`
- 原生探测与共享裸仓库隔离背景：
  [原生身份说明](../.agents/notes/implemented/bug-fix/2026-11-16-native-owner-git-identity.zh.md)
