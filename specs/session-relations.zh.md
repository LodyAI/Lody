# Session 关系与操作目标

Status: draft
Translation: current

[English](session-relations.md)

## 关系

根对话 A 可以包含子 Tab T（`parentSessionId=A`），也可以创建独立对话 B
（`openedBySessionId=A`）。T 创建 C 时，C 记录精确来源 T，并以
`openedByRootSessionId=A` 补充可路由的根。独立对话保留自己的工作区。

可选字段 `parentConversationId`（`SessionId | null | undefined`）将可调整的逻辑父子关系与不可变的创建来源（`openedBySessionId`）及物理工作区包含（`parentSessionId`）解耦：

- 省略（`undefined`）：沿用 `openedBySessionId`（兼容既有对话）。
- `null`：显式脱离为顶层独立对话，回到自身仓库/项目分组，不再属于原父对话的连同归档、状态树与整树停止协作范围，但保留 `openedBySessionId` 来源记录。
- `<SessionId>`：显式挂载到该根对话之下（支持将独立对话挂载为子对话或改挂到其他父对话）。

通过 UI 菜单/选择器或 MCP `lody_session_manage(action: "set_parent")` 调整 `parentConversationId` 仅允许用于未归档的根对话，需要管理权限，且拒绝子 Tab、已归档目标、指向自身或形成环路；若传入子 Tab 作为父目标，校验前会规范化到其根对话。

归档 A 总是包含 A 和 T；B、C 及其逻辑后代只有在用户选择时才一并归档。归档一个有未归档子对话的
对话前，客户端先弹窗询问，显示子对话数量及其中正在工作的数量，用户可选择全部归档或仅归档此对话。
CLI 与 MCP 归档仍只按包含关系。恢复和删除仍按包含关系选择目标。

| 操作           | 目标及要求                                                               |
| -------------- | ------------------------------------------------------------------------ |
| 归档           | 本身和子 Tab；从就绪的 Repo 读取一份快照，不依赖 UI 投影                 |
| 连同子对话归档 | 另含沿解析后逻辑父关系递归找到的后代（需用户明确选择）；读取方式同上     |
| 恢复           | 本身和直接子 Tab；从就绪的 Repo 读取一份快照，不依赖 UI 投影             |
| 永久删除归档根 | 本身和直接子 Tab；从就绪的 Repo 读取一份快照，不依赖 UI 投影             |
| 精确删除       | 仅调用方传入的 id；不要求全局缓存就绪，供创建补偿及显式清理使用          |

仅支持一层 Tab 包含，创建路径拒绝嵌套 Tab。独立对话可继续创建或挂载子对话；连同子对话归档、状态树与整树停止协作遍历去重并防止循环。
一个条目同时具有包含关系和逻辑父关系时，包含关系优先。单独的 `openedByRootSessionId` 不作为归档边。
列表过滤、置顶、折叠不影响归档目标。逻辑父关系与来源关系均不赋予恢复或永久删除的所有权。

恢复 A 只恢复 A 和 T，B、C 可分别恢复。永久删除 A 只删除 A 和 T，B、C 仍存在。
精确删除 T 只删除 T。终端关闭、运行时释放、启动配置及 worktree 清理必须遵循各操作的目标集。

## 无交互归档后的完成标记

CLI、MCP 或合并后自动归档 A 和 T 成功后，会尝试将空闲的 B、C 及其逻辑后代标为已完成。
遍历从归档组出发，沿当前逻辑父关系递归，保留精确的标签页来源，遇到显式脱离即断开。
忙碌、有本机已知的开放 PR 或尚未到提醒时间的会话保护整条分支。已归档或仍处于已完成
分区的节点保留原状，继续向下遍历。有新活动后回到待处理分区的会话，空闲时可再次标记。

本次操作共用一个时间戳，完成时间不早于最新活动、消息或创建时间，并清除过期提醒。
这一处理不会扩大归档等待范围、停止独立工作或回滚归档。桌面确认选项和显式 MCP 完成
操作的范围保持不变。

## 删除后的来源

删除开启者后，存活对话保留 `openedBySessionId` 和 `openedByRootSessionId`。
元数据加载完成后，只有精确来源和路由根都存在时才能反向导航；否则可展示已删除来源，
不得导航到不存在的 Session。不要求保存墓碑标题。归档列表仍可按来源缩进显示，
但显示关系不扩大恢复或删除目标。

## 就绪、生命周期与失败

根验证与目标发现使用同一份存活 Session 元数据快照，由文档 room id 确定身份，排除删除条目。
读取失败、根不存在或已删除时，在写入和终端关闭前拒绝，不回退到 UI 缓存。
UI 元数据 readiness 只负责展示，不是业务目标发现的边界。

runtime 必须已完成所选元数据源的首次同步。桌面本地操作使用本地数据平面，不要求云端连通。
CLI 的归档、恢复和删除均须在发现目标前成功同步元数据，即使初始化曾降级继续。

操作捕获 runtime，并在第一次写入前确认仍为当前实例。开始写入后固定使用该 runtime 和目标集。
保证范围是所观察到的 Repo 快照，不包括离线副本，也不构成阻止后续创建的原子屏障。
精确删除和普通 Tab 关闭不依赖此发现边界。

归档写入幂等但非事务，失败向调用方报错，之前的目标可能已归档；对已归档根重试仍重新发现后代。
成功写入继续触发既有运行时停止与 worktree 清理；终端关闭在各次写入成功后尽力执行。
回滚元数据无法撤销资源停止。永久删除先处理子会话，再处理根。

worker 监督、状态聚合、未读及权限路由、worker 面板和交接行为不在此契约内。

## 证据

客户端入口为 `packages/components/src/hooks/use-session-actions.ts`，CLI 入口为
`apps/cli/src/commands/session.ts`；MCP 归档调用 CLI。共享关系与归档选择器为
`packages/shared/src/session-relations.ts`。两端已有的 action/command 测试覆盖行为。
反向导航由 `packages/components/src/lib/session-navigation.ts` 负责。

#569 实现了原本仅按包含关系操作的基线；
[后代归档决策](../.agents/notes/implemented/bug-fix/2026-09-13-session-archive-descendants.zh.md)
使归档递归；#1772 恢复为仅按包含关系，
[子对话归档确认](../.agents/notes/implemented/feature/2026-10-22-archive-sub-conversation-confirmation.zh.md)
让递归归档成为用户的显式选择。本修订仍为 draft。
[Repo 快照决策](../.agents/notes/implemented/architecture/2026-09-17-session-operation-metadata-snapshots.zh.md)
通过两端共用的 [快照读取入口](../packages/shared/src/session-operation-targets.ts)
修复 [#574](https://github.com/LodyAI/Lody/issues/574) 的发现缺口，不改变关系规则。
