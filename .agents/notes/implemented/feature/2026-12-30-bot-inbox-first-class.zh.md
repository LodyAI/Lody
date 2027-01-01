# 一等公民的每用户 Bot Inbox 存储

Status: implemented
Translation: current

[English](2026-12-30-bot-inbox-first-class.md)

## 摘要

Bot 交互卡片此前分散在三套互不对齐的机制里：`SessionMeta.bot.pendingDecision*`、`bot_message.actionResolutions` 以及前端 `localStorage` 关闭记录。现在 Bot Inbox 卡片成为 `{workspaceId}:bi:{userKey}` 中按用户隔离的一等公民记录，统一由 CLI daemon 写入，每个领域保留唯一合法的结算路径和确定性唤醒。

## 决策

- **每用户独立存储**：规范化 `BotInboxCardDoc` 存储在按需加载的每用户 Flock 文档 `{workspaceId}:bi:{userKey}` 中，而不再从元数据、历史动作或每 Bot 任务房间投影。私有卡片严格归属对应用户，首屏 Inbox 无需打开每个 Bot 的 Flock 房间。
- **daemon 单写者与先落库后唤醒**：`BotInboxService` 通过 `lody_bot_inbox` 与 `session/bot-inbox` 统一管理卡片写入。Agent 更新保留 `engagementSource` 与 `engagedAt`；人工动作先持久化结算结果，再入队确定性唤醒（`botInboxResolve:<cardId>`），避免投递失败前卡片已消失的竞态。
- **统一生产者**：`lody_bot_send_message` 创建并关联 `inboxCardId`，`BotCollabRequestService` 将收到的 `pending` 同事请求同步至接收方的 Inbox 存储。`BotCollabInboxSource` 仅保留外发通知以及本地私有的 `draft_ready` 草稿审阅（共享 `dedupeKey: bot-collab:<requestId>`，避免重复卡片且绝不把草稿正文同步进 Flock）。
- **领域归属保护**：领域卡片（`permission`、`secret`、`pr_gate`、`question`）及带领域 `subjectRef` 前缀的卡片拒绝通用 `resolve`/`dismiss`。权限卡走实时 ACP 交互响应，行内问题存于 `SessionDoc.botQuestion`（`botQuestionAnswer:<questionId>`），PR 门禁保留 GitHub `headSha` 校验。
- **注意力生命周期**：daemon 后台扫描（`BotInboxSweep`）到期恢复 snooze 卡片并确定性唤醒（`botInboxSnooze:<cardId>:<snoozeUntil>`），在 24 小时过期、Bot 归档或会话树失败时重置非零优先级，维护非保护类活跃卡片的前 3 席自动 pacing，按真实对象规模自动升级 `effort`，并防止打开冲突的重复 PR 卡。
- **系统提示词纪律（2026-12-31 负责人批准）**：`bot-system-prompt.md` 直接移植 DevinBot `bot_main` 的通信规则、文风与去噪音规范、Needs you 建卡卫生、双向门/单向门授权边界及尺度示例（仅替换成 Lody 实际工具名）；内置 Bot skills（含 `bot-onboarding`）暂缓。
- **界面呈现**：Bot Inbox 仅在顶部居中的独立变形卡片 `BotNeedsYouDeck`（`packages/components/src/components/bot/bot-needs-you-deck.tsx`）中渲染，不进入 `GlobalInboxIsland`（Bot 详情路由通过 `hideCollapsedPill` 隐藏全局收起 pill）；桌面端 Bot 详情把 `New chat` 与侧栏切换并入头像同行右侧。未结算的行内 `bot_question` 停靠在 Composer 外层 concentric wash tray 内（`BotQuestionEyebrow`）。
- **并发与领域隔离（已通过 TLA-ts 校验）**：`BotInboxService`、`BotInboxSweep` 与 `BotCollabRequestService` 全部在 `upsertBotInboxCardInRepo` 写闭包内基于最新 `existing` 计算转换（sweep 带 `updatedAt` 乐观校验），杜绝旧快照重开或覆盖已结算卡片。`BotDomainCardService` 保护已结算 PR/权限卡并清除残留 snooze 字段。`applyAgentInboxMutation` 禁止对域卡片执行状态/snooze 修改，`BotNeedsYouDeck` 在 `!isGenericInboxSettleAllowed` 时隐藏通用 `Snooze`/`Dismiss` 按钮。`BotQuestionService` 在 `applyHistoryAction` 失败时回滚 `doc.setBotQuestion`。`BotConnectionRuntime` 用单调 `connectionStartGen` 与 `row.enabled` 隔离旧 handle 回调，在 `upsert` 与 `toggle(true)` 间共享 `upsertQueues[pluginId]` 并在 SQLite 事务内复检冲突，对 `handleConfirmPairing` 按连接加锁。

## 否决的方案

- **继续使用元数据/历史投影**：保留多套互相冲突的关闭状态，无法支撑 snooze、pacing 与独立生命周期。
- **放进每 Bot 的 Flock 房间**：破坏首屏 lazy Inbox 约束，并把用户私有卡片混入 Bot 任务状态。
- **为领域卡片提供通用 PATCH resolve**：会让聊天操作绕过 ACP 权限响应、PR `headSha` 校验或凭据弹窗。
- **搬运 Go/PostgreSQL 控制面或移除 Beta 门控**：Lody 保持基于 Loro/Flock 与 TypeScript CLI daemon 的本地优先架构，`botModeFeatureEnabledAtom` 永久默认关闭。

## 局限与权衡

- 当前版本的 `lody_bot_inbox` 与 `lody_bot_question` 仅在 owner daemon 可用，共享成员路由暂缓。
- 无 `inboxCardId` 的旧历史消息仍只读兼容 `bot_message.card` / `actionResolutions`；新卡片不再写入 `SessionMeta.bot.pendingDecision*`。
- 跨成员协作请求不包含机器本地附件引用，因为当前没有跨成员附件 blob 存储。
- 面向 Agent 的 secret 请求/保险库卡片暂缓，连接器继续使用原生凭据弹窗。
- Rust CLI（`apps/cli-rs/**`）不在本次范围内。

## 归属

- [CLI Bot 规则](../../../../apps/cli/src/bot/AGENTS.md)
- [Bot UI 规则](../../../../packages/components/src/components/bot/AGENTS.md)
- [Inbox 规则](../../../../packages/components/src/inbox/AGENTS.md)
- [Loro Streams UserSpace](../../../docs/loro-streams-user-space.md)
