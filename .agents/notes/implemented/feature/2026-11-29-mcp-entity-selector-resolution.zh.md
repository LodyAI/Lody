# MCP 边界的无状态实体选择器解析与受限候选提示

Status: implemented
Translation: current

[English](2026-11-29-mcp-entity-selector-resolution.md)

## 摘要

会话提及、Agent Role 提及、Machine 标识、Agent 配置、本地项目和工作区 MCP 服务都使用 36 位 UUID，模型在把这些长标识抄写进工具参数时偶发出现单字符错漏。现在 MCP 与 CLI 入口会在持久化 Operation 指纹或确认卡片之前，把可读选择器——当前与近期 Turn 的 `MessageTextSpan` 标签、唯一 `@slug`、目标别名、名称以及 Git 风格唯一短 ID 前缀——无状态解析为规范 UUID，同时在 Loro CRDT、`LodyOperationStore` 和 `lody://` 深链中继续只存规范 UUID。选择器存在歧义或拼写偏差时，边界在既有严格 `LodyError` 消息内失败关闭，并附上按调用者读写权限过滤后的 `Did you mean` JSON 候选（`shortId`、`name`/`title`、`slug`）。代价是未被提及的同名实体或撞车的短前缀仍需一次澄清轮次，而不引入有状态的会话级短句柄表。

## 决策

- **无状态解析优先级。** [entity-selector.ts](../../../../apps/cli/src/mcp/entity-selector.ts) 按固定顺序解析选择器：
  1. 精确规范 ID、`lody://` / `session://` 链接、完整 Markdown 会话链接（`[@Title](lody://session/<id>?workspace=<id>)`）以及 Role 行内复合标记（`roleId@machineId`）。
  2. 先读当前驱动 Turn（`sourceTurnId`）、再按从新到旧扫描调用方会话最近最多 25 条用户 Turn 中经 `sanitizeMessageTextSpans` 校验的 `MessageTextSpan` 记录。驱动 Turn 的 span 可直接消解同名会话，并在用户提及多机器 Role 的具体目标时同时给出 `roleId` 与 `machineId`。
  3. 可读范围内的唯一 `@slug`、多机器 Role 目标 `alias` / `@targetSlug`、大小写不敏感的唯一名称（本地项目同时支持 `rootPath`），以及在活跃已授权会话中唯一的显式 `@session-title-slug`。
  4. 4 至 35 位的唯一短 ID 前缀；命中多个已授权实体时以 `*_AMBIGUOUS` 失败关闭。
- **持久化准入前规范化。** `lody_session_create`、`lody_session_chat`、`lody_agent_role` 与 `lody_schedule` 在计算重试指纹、写入 `LodyOperationStore` 或写入 Loro 提议记录前先将选择器还原为规范 UUID。使用 `@slug`/短前缀与使用规范 UUID 重试同一 `operationId` 或 `requestId` 会命中同一规范指纹；同时对已受理的单条或批量 `lody_session_create` 与 `lody_session_chat` 使用规范 ID 重试时，会在目录同步前基于 `LodyOperationStore` 冻结的命令与 Role 快照优先核对请求，即使处于冷副本或所选 Role/MCP 条目已删除也能返回原快照（冲突输入仍报 `OPERATION_ID_REUSED`）。首次选择器请求遇到尚未完成同步确认的冷目录时，统一返回可重试的 `SYNC_UNAVAILABLE`（含 `lody_schedule` 经 daemon IPC 返回的结构化错误），而非误报 `NOT_FOUND`。
- **严格错误结构内的失败关闭候选提示。** `LodyErrorSchema` 保持 `.strict()` 以兼容 SQLite 与 Loro `operation_completion`。未命中与歧义错误在 `error.message` 末尾附带基于前缀/子串与有界 Damerau-Levenshtein 距离排序的 `Did you mean` JSON 候选（`shortId`、`name`/`title`、`slug`）。
- **可见性与权限边界。** daemon 会话工具入口在单次调用开始时冻结活动 Turn 的 `(requesterUserId, sourceTurnId)`，若 Turn 在异步读取期间结束则失败关闭，绝不退回 daemon 账号身份。`lody_session_create` 传入精确 `role.id` 时保持原有目录直达契约；而通过名称、`@slug`、别名、短前缀匹配、`lody_catalog` 读取以及生成 `Did you mean` / 目标机器错误提示时，均经 `canReadAgentRole`（`lody_agent_role` 的 `update` 经 `canManageAgentRole`）过滤，并对各目标机器逐机鉴权后再决定是否披露 `machineId`、`machineName` 与目标 `alias`。会话候选复用逐会话读取鉴权（含共享机器上的 `localProjectId` 与 `rootSessionId` 权限判定），且在鉴权异常影响前缀/`@slug` 唯一性判定时返回可重试的 `SYNC_UNAVAILABLE`；机器、AgentConfig 与本地项目候选在读取目标机器 Flock 前先校验目标机器访问权，并按 `config.machineId` 收窄合并后的旧版 AgentConfig 元数据。

## 考虑过的方案

- *按工作区通过 `tools/list_changed` 动态下发 JSON Schema `enum`：* 因与 [MCP 动作工具](2026-11-21-mcp-action-tools.zh.md) 相同的约束被排除：会话中途变更工具 Schema 会破坏提示缓存、在会话较多的工作区显著膨胀 `tools/list`，且部分 MCP 客户端会忽略列表变更通知。
- *在 SQLite 中维护有状态短句柄表（`S1`、`R1`、`M1`）：* 暂不采用。跨 daemon 重启、远端副本与派生子会话维护双向句柄映射会增加额外状态生命周期，而无状态的 `@slug`、Turn 提及 span 与 8 位短前缀已能避免手抄 36 位 UUID。
- *在写操作中对近似 UUID 自动纠错执行：* 不采用。`lody_session_chat`、`lody_session_manage`、`lody_agent_role` 或 `lody_schedule` 上的单字符编辑距离可能把指令发往错误的会话或机器；失败关闭并返回结构化候选既保证目标安全，又让下一次调用可直接传入精确标识。

## 影响

- 在不改动传输协议 Schema、Loro 文档格式与 `lody://` 深链的前提下，衔接 [会话提及 URI 与粘贴](2026-09-18-session-mention-uri-and-paste.zh.md) 和 [资源发现](2026-09-27-resource-discovery.zh.md)。
- 通过具体目标标签（`@Role-Machine` 或 `@alias`）提及多机器 Role 时，`lody_session_create` 无需再重复传入 `agentRoleMachineId`；若显式传入冲突的 `agentRoleMachineId`，仍以 `AGENT_ROLE_MACHINE_NOT_FOUND` 失败关闭。

## 验证

- 同名会话下的驱动 Turn 与历史 Turn `MessageTextSpan` 解析、多机器 Role `@slug` / `alias` / 短前缀创建与重试幂等、`lody_catalog` 与 `lody_agent_role` 选择器规范化，以及 `Did you mean` 对他人私有 Role 和未授权会话的隔离：[daemon 会话工具测试](../../../../apps/cli/src/mcp/daemon-session-tools.test.ts)。
- 目录 `list`/`get` 的机器名、Role `@slug`、短 ID 前缀与 Turn 提及解析及候选提示：[资源发现测试](../../../../apps/cli/src/lib/resource-discovery.test.ts)。
- 定时任务 `propose` 在 `existing_session`、Role `@slug`、机器名、AgentConfig 短前缀与本地项目名上的规范化及重试幂等：[定时任务命令服务测试](../../../../apps/cli/src/lib/schedules/schedule-command-service.test.ts)。
- CLI 会话命令的机器、AgentConfig 与本地项目前缀/名称解析及候选提示格式：[会话命令测试](../../../../apps/cli/src/commands/session.test.ts)。
- 未在外部托管 ACP 模型提供商上做端到端在线调用错字恢复率基准测试。
