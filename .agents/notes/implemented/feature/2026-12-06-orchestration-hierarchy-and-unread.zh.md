# 可变编排父子层级、回执对称未读机制与折叠父行状态聚合

Status: implemented
Translation: current

[English](2026-12-06-orchestration-hierarchy-and-unread.md)

## 摘要

当一个 Lody 会话编排多个子会话时，所有派生会话此前都会永久绑定在发起会话下，并在完成后点亮人类未读红点——即使编排 Agent 已经消费了结果；而开启一个独立分支任务时，也无法脱离父节点或跳过回执。本次设计保持所有 Lody Session 在侧栏透明可见（否决“隐藏/内置 Lody 会话”第三态），将可变逻辑父节点（`parentConversationId`）与不可变创建来源（`openedBySessionId`）及工作区包含关系（`parentSessionId`）解耦，按回执对称性驱动未读水位（`unreadMessageAt`：`standalone: true` 提醒人类，Agent 消费的子任务正常完成保持静默但仍暴露等待审批与失败），新增 `lody_session_manage` 的 `set_parent` / `settle` 动作，并在折叠父行时聚合隐藏子对话状态。Agent（MCP）与人类（菜单与搜索选择器）均可双向调整父子关系；侧栏拖拽改父节点与原生移动端菜单 UI 留待后续。

## 问题

- **琐碎派生的未读打扰**：委派子对话由另一个 Agent 消费回执，正常完成后仍点亮人类未读点，干扰严重。
- **关系僵硬不可调整**：`SessionMeta.openedBySessionId` 同时承担创建来源和展示/操作层级，导致无法脱离父节点开启独立分支，也无法把已有独立对话挂载到某个父对话下。
- **折叠父行隐藏异常**：手动折叠父对话后，子对话的等待授权、运行中与失败状态完全不可见。
- **已完结子对话滞留 Focus**：子对话完成后停留在「进行中」，需要人类手动逐个标记完成。

## 决策

- **不引入“内置/隐藏 Lody 会话”第三态**：每个 Lody Session 都在侧栏透明呈现，避免破坏对话交互与计费/配额透明性。一次性轻量只读调研优先使用运行时原生 subagent。
- **新增可变逻辑父字段 `parentConversationId`（`SessionId | null | undefined`）**：
  - `undefined`（默认/兼容旧数据）：沿用 `openedBySessionId`。
  - `null`：显式脱离为顶层独立对话，回到自身仓库/项目分组，不再属于原父对话的连同归档、状态树与整树停止协作范围，但完整保留 `openedBySessionId` 用于反向跳转。
  - `<SessionId>`：显式挂载或改挂到指定活跃根对话下（共享校验拒绝子 Tab、已归档目标、指向自身与环路）。
  - 侧栏保持最多一层缩进；信息栏关联对话树（`SessionRelationsChip`）展示完整多级逻辑树。
- **回执对称性与 `unreadMessageAt` 水位**：
  - `lody_session_create({ standalone: true })` 持久化 `parentConversationId: null` 与 `_lodyStandaloneCreate: true`，跳过 Role 同机自动开 Tab，输入落盘后立即完成 Operation 且不向发起方 Inbox 派发回执/唤醒，并在正常完成时点亮人类未读。
  - 默认子任务与 `lody_session_chat` 存在 Agent 回执消费方：正常完成照常推进 `lastMessageAt`（保留排序、PR 轮询与 7 天自动沉降），但保持 `unreadMessageAt` 静默（如此前已有人类未读则保留水位、绝不抹除）。等待授权/提问（`Waiting`）与未查看失败回合（红色感叹号 `hasFailedTurn`）仍会展示；人类发消息后恢复正常未读提醒。手动点击「标记为未读」会同步抬升 `unreadMessageAt`，保证静默子对话也可手动标未读。
  - 未读按 Tab 各自计算。子 Tab 的活动仍会推进所在工作区主会话的 `lastMessageAt`（排序、沉降、worktree 清理与 PR 轮询把整个工作区视为一体），但不推进它的 `unreadMessageAt` 或 `lastReadAt`：前者会让每条子 Tab 消息都点亮主 Tab，后者会让读子 Tab 时清掉主 Tab 自己的未读。CLI 与渲染端的汇总都按静默活动写入。展示整个工作区的界面对各 Tab 的未读取并集。
- **双向调整与显式 `settle`**：
  - Agent 侧通过 `lody_session_create`（互斥联合类型 `SessionCreatePlacement` 承载 `standalone`、`parentConversationId` 与 `useCurrentSessionAsParent`）、`lody_session_manage`（`set_parent`、`settle`，支持单条与 1–20 批量；目标运行中回合由 `TurnHandle.settleOnCompletion` 绑定到当前 `turnId`，并在完成写入通过共享单调 `computeActivityWatermarkPatch` 原子补写 `settledAt`，不回退水位也不覆盖更新的 snooze）和 `lody_session_list`（`parentConversation` 过滤及 `parentConversationId` / `settledAt` 字段）操作。因果发送方（`turnNotificationAudience`）与提醒对象（`resolveEffectiveTurnAudience`）严格分离；`standalone` 创建 Operation 在 `LodyOperationStore.finish` 中原子持久化终态 `items_json`，并将 `operation_progress` 卡片稳定在 `'created'`。
  - 人类侧在侧栏行菜单、`SessionHeaderMenu`、移动端 WebView 菜单与 `SessionRelationsChip` 中提供入口，统一唤起工作区单例 `<ParentConversationPickerHost />`（关闭零 Hook 订阅，从实时 `allActiveSessionsAtom` 推导当前根父节点与合法候选）。
- **常驻指引**：`SESSION_CREATE_EFFECTS_GUIDANCE` 保留产品负责人批准的轻量只读调研优先使用原生 subagent 的建议。仅移除原先主动 settle 的句子并不足够，因为 Agent 仍会从 `lody_session_manage` 的 `settle` 摘要和帮助文案推断出应主动将已完成子对话移出「进行中」，导致用户尚未看到结果就已收起。产品负责人（`zxch3n`）因此批准在 `SESSION_COLLABORATION_GUIDANCE`、`lody_session_manage` 摘要/帮助以及 Rust 对齐镜像（`apps/cli-rs/crates/entry/src/{mcp_http.rs,mcp_skills.rs}`，同时服务 CLI-rs 与 Rust engine `lody-app-server`）中加入一句明确指引：不要自动将已完成的子对话标记为已完成，仅在用户明确要求时调用 `lody_session_manage(action="settle")`。
- **折叠父行状态聚合**：父对话行仍默认展开、纯手动折叠；折叠时将隐藏子对话状态按行优先级（`sendFailed > waiting > working > sending > failedTurn > unread`）汇总到父行右侧单一状态槽 `SidebarRowEndSlot`，数量仅置于悬停提示与无障碍标签中，不增加行内计数徽章。

## 备选方案

- **隐藏/内置 Lody 会话容器**：否决。引入影子容器会增加学习成本、限制交互，并使按会话计费/配额变得不透明。
- **改挂或脱离时直接改写 `openedBySessionId`**：否决。不可变因果来源一旦改写无法还原，且“跳转到发起会话”与对话顶部自动创建来源卡仍需它。
- **在 Agent 消费回合中不推进 `lastMessageAt`**：否决。`lastMessageAt` 同时驱动时间排序、PR 轮询高优先级通道与 7 天自动沉降，独立引入 `unreadMessageAt` 才能无副作用地解耦。
- **本期同时实现侧栏拖拽挂载/脱离**：延期。侧栏已有 Focus/Pinned 排序拖拽与对话引用拖拽，优先通过菜单与搜索选择器交付完整能力，避免手势冲突。

## 影响

- 不识别 `parentConversationId` 与 `unreadMessageAt` 的旧客户端自动回退到 `openedBySessionId` 与 `lastMessageAt`，完全向后兼容。
- `apps/cli/src/mcp/skills/lody/` 保持与所固定 `skills` 子模块一致；待配套 `LodyAI/skills` PR 合入并更新子模块后，运行 `pnpm --filter lody run sync:lody-skill` 同步内置 MCP skill。

## 验证

- 共享关系、未读水位、树构造与操作目标规则：`packages/shared/tests/session-operation-targets.test.ts`、`packages/shared/tests/status-view.test.ts`。
- CLI MCP schema、daemon `set_parent` / `settle` / `standalone` / 静默未读及 coordinator 恢复重放：`apps/cli/src/mcp/lody-mcp-server.test.ts`、`apps/cli/src/mcp/daemon-session-tools.test.ts`、`apps/cli/src/orchestration/operation-coordinator.test.ts`。
- 桌面与 WebView UI 嵌套、Workspace 分组、折叠父行聚合、关系树/芯片、选择器弹窗、已读回执与管理守卫：`packages/components/tests/session-list-opened-by.test.ts`、`packages/components/tests/session-relation-tree.test.ts`、`packages/components/tests/session-relations-chip.test.tsx`、`packages/components/tests/session-read-receipt.test.ts`、`packages/components/tests/use-session-actions-management.test.ts`。
- 未验证 / 不在范围内：`apps/mobile` 原生 Swift/Kotlin 菜单项（原生端通过 `@lody/shared/status-view` 自动继承层级与未读逻辑）、新旧版本多机混跑实测，以及侧栏拖拽改父节点。
