# 内置 Agent 账户配置

Status: draft
Translation: current

[English](agent-account-profiles.md)

用户可通过在设置中添加多个 Provider 条目，在同一台机器上为内置编码 Agent（`codex`、`claude`、`grok`、`minimax`）并行配置多个订阅账号。某类 Agent 在机器上的首个配置默认使用本机默认目录，保留终端已有登录；继续添加同类 Provider 时默认创建新的独立隔离账号。未绑定账户配置的存量 Provider 保持原有默认目录行为和历史记录。基于服务商条款（ToS），`antigravity` 与 `kimi` 不提供多账号隔离，设置弹窗会明确说明原因。

## 归属与隔离

每个受管 Provider 在执行机器 `<LodyDataDir>/agent-profiles/<agentType>/<profileId>/`（Codex 为 `<LodyDataDir>/codex-profiles/`，见 [Codex 账户配置规范](codex-account-profiles.zh.md)）下拥有一个不可变账户绑定。目录权限为 `0o700`，拒绝软链接，并被列入远程文件预览黑名单。Machine Flock 中的共享配置仅保存不透明引用与共享资产开关（`accountProfile`、`profileSharedAssets`），不含凭据或本机路径。

各 Agent 通过未修改的官方运行时实现隔离：

- **Codex**：`CODEX_HOME`（`codex-default` 文件或既有 keyring）与进程级 API-key 回环转发器（[Codex 账户配置规范](codex-account-profiles.zh.md)）。
- **Claude Code**：规范化的 `CLAUDE_CONFIG_DIR`（去除尾部斜杠以匹配 macOS Keychain 路径哈希），清理继承的 OAuth 与路由环境变量，并在删除时执行 `claude auth logout` 避免 Keychain 残留孤儿项。
- **Grok**：在私有目录中通过 `GROK_HOME` 隔离。
- **MiniMax Code**：在私有目录中通过官方 `MINIMAX_DATA_DIR` 隔离（清理继承的 `MINIMAX_*`/`MCODE_*` 并保留宿主运行时定位路径），并在 ACP 协议认证完成后标记账号就绪。

受管账户拒绝自定义二进制覆盖与改变身份的环境变量。守护进程声明 `agentAccountProfiles` v1；持久化配置写入无效的 NUL 前缀遗留保护标记（`claude`/`grok` 编码于 `runtimeOverrides`，`minimax` 编码于 `env.MINIMAX_CODE_PATH`），仅支持该协议的读取方予以剥离，确保旧守护进程失败退出而不回退到全局登录。

## 生命周期、登录体验与共享只读资产

同一 Agent 的不同独立账号可并发认证（按 `configId` 加锁），共享默认目录的旧配置保留按 `agentType` 串行。所有受管账号均允许在编辑界面原地重新登录（在各自私有目录内更新凭据，并刷新作用域化的配额快照）；更改认证模式或 API Base URL 仍须新建 Provider。删除时先记录移除标记，待活跃进程退出后清理凭据并保留对话历史。

授权面板提供与“打开授权页面”并列的**复制链接**按钮（包含授权 URL 确认前的**授权并复制链接**，确认后直接复制而不自动打开浏览器），并对独立隔离账号默认关闭自动拉起浏览器，便于用户在指定浏览器配置或无痕窗口中完成不同账号的登录。支持独立账号的表单底部展示轻量合规提示；禁用多账号隔离的 Agent（`antigravity`、`kimi`）会在设置界面明确说明遵从服务条款且共用机器默认登录。

每个账号的 `home/` 始终保持真实目录（保护沙箱与路径哈希 keyring）。可选开关 **`profileSharedAssets`**（默认关闭，创建与编辑时均可调整）仅在 `home/` 外维护 Lody 所有权标记，定向软链或复制只读的本机全局 Skills 与指令文件（`CLAUDE.md`、`AGENTS.md`；Windows 目录使用 NTFS junction，单文件在权限受限时降级为副本）。凭据、锁文件、设置及会话历史永不共享。

## 证据、配额与验证范围

Grok 与 Codex OAuth 配置支持按 `agentConfigId` 隔离订阅配额。在 `acp-extension-claude` 的用量读取器支持读取 `CLAUDE_CONFIG_DIR` 与对应 macOS Keychain 路径哈希之前，受管隔离 Claude 配置暂不开放配额显示与刷新，避免误读全局账号用量；MiniMax Code 不宣称 `rateLimits`。

实现归属：[共享契约](../packages/shared/src/agent-account-profile.ts)、[账户存储](../apps/cli/src/agent/agent-profile-store.ts)、[运行时隔离](../apps/cli/src/agent/agent-profile-runtime.ts)、[共享只读资产](../apps/cli/src/agent/agent-profile-shared-assets.ts)、[预览路径黑名单](../packages/shared/src/node/file-preview-path-policy.ts)。

macOS（`darwin-arm64`）对固定版本 `claude 2.1.337` 与 `grok 1.0.104` 的实测验证了 `CLAUDE_CONFIG_DIR` 下 `.claude.json` 隔离与 `CLAUDE_CODE_OAUTH_TOKEN` 优先级以及 `GROK_HOME` 目录隔离。Windows 真机执行、真实 `mcode`（`MINIMAX_DATA_DIR`）实机探测与完整多账号浏览器端到端登录留待后续验证。
