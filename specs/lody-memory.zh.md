# Lody Memory

Status: draft
Translation: current

[English](lody-memory.md)

## 场景与决策

用户希望 Bot 与 Agent Role 能够在跨会话中保留持久、可查看的知识，而无需修改各
Harness 的全局配置，也无需把个人记忆提交进项目代码仓。Lody Memory 在
[Agent Role 记忆 Provider](agent-role-memory.zh.md) 的现有 Provider 体系之外，新增
一套基于 Markdown 文件系统的一等记忆库（`providerId: 'lody-memory'`）。

Lody Memory 将 Bot 原先独立的 `tone` 与 `instructions` 字段合并为记忆库根目录的
`SOUL.md`，并与作为入口索引的 `MEMORY.md` 共同存放。

## 核心保证

- **单个挂载**：每个 Bot 以及每个 Agent Role 机器目标最多持有 1 个 `MemoryBinding`
  （`{ providerId, memoryId }`）。跨 Bot 或跨 Agent Role 共享记忆时，将双方指向同一
  `memoryId`（共享 `SOUL.md`、`MEMORY.md` 与库内全部文件）。
- **通过内置 MCP 限定访问范围**：绑定 Lody Memory 的会话通过 6 个内置
  `lody_memory_*` 工具（`list`、`read`、`search`、`write`、`move`、`delete`）访问记忆，
  不提供仓库选择参数。检索与文件操作严格限定在当前会话绑定的记忆库内。
- **默认可写，跨成员请求保持只读**：常规 Bot 会话（主 Bot、Specialist、trigger、
  channel 及可访问的工作区共享成员会话）与绑定了 Lody Memory 的 Agent Role 会话均默认
  可读写所绑定的记忆库。跨成员 `collab_request` 执行继续维持既有只读工具白名单，不绑定
  `memory`，也不暴露任何 `lody_memory_*` 工具。
- **Prompt 数据边界**：`MEMORY.md` 在会话启动时以有界、转义后的数据块注入，而非受信任
  指令。
- **本地优先与自动 Git 历史**：默认本地构建将每个记忆库保存在
  `<LODY_DATA_DIR>/memories/<memoryId>/`（`memoryId` 限制为
  `/^[a-z0-9][a-z0-9._-]{0,63}$/` 以兼容跨平台文件名），并在创建时自动执行 `git init`
  与仓库级提交身份配置。Lody 对单个记忆库的并发写入做串行互斥，仅暂存本次实际修改的
  路径，无变更时跳过提交，且不因目录中存在外部手动修改的无关文件而阻断写入。
- **结构路径与进程隔离**：相对路径禁止向上穿越、访问 `.git` 或通过符号链接逃逸。
  `memories` 目录被无条件排除在远端文件预览之外。启动 ACP 会话时会克隆环境变量、清除
  继承的 Provider 记忆变量（`NMEM_AGENT_ID`），再仅写入当前绑定。后台入队的 Bot 回合在
  显式清空时不会继承历史 `memory`。
- **可选云端存储边界**：云端记忆库（`storage.kind === 'cloud'`）通过受 `cloudMemory`
  平台能力门控的厂商中立存储端口同步内容文件（不含 `.git/`）。本地开源构建该端口为空，
  不发起云端请求。记忆库元数据保存在 Workspace Flock 的 `['memoryRepo', memoryId]` 中，
  本地与云端迁移时 `memoryId` 与既有绑定保持不变。

## 当前状态与证据

- **Phase 0 已实现**：
  - [`bot-turn-enqueue.ts`](../apps/cli/src/bot/bot-turn-enqueue.ts)、
    [`bot-collab-request-service.ts`](../apps/cli/src/bot/bot-collab-request-service.ts)、
    [`card-actions.ts`](../apps/cli/src/automations/connectors/card-actions.ts)、
    [`connection-runtime.ts`](../apps/cli/src/automations/connectors/connection-runtime.ts)
    与 [`service.ts`](../apps/cli/src/automations/connectors/service.ts) 中的显式
    `undefined` 覆盖清理及后台回合 `memory` 清空。
  - [`memory-providers.ts`](../apps/cli/src/lib/memory-providers.ts) 与
    [`session.ts`](../apps/cli/src/session/session.ts) 中的环境变量克隆与记忆变量剥离。
  - [`file-preview-path-policy.ts`](../packages/shared/src/node/file-preview-path-policy.ts)
    中对 `memories` 的无条件拒绝。
- **后续阶段待实现**：共享 `memory-repo` 契约与 RPC、`cloudMemory` 平台能力与端口、本地
  后端、内置 `lody_memory_*` MCP 工具、`SOUL.md` 迁移及设置页/Bot 界面。
