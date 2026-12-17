# Lody Memory

Status: draft
Translation: current

[English](lody-memory.md)

## 场景与决策

用户希望 Bot 能够在跨会话中保留持久、可查看的知识，而无需修改各 Harness 的全局配置，
也无需把个人记忆提交进项目代码仓。Lody Memory 在
[Agent Role 记忆 Provider](agent-role-memory.zh.md) 的现有 Provider 体系之外，新增
一套基于 Markdown 文件系统的一等记忆库（`providerId: 'lody-memory'`，`scope: 'bot'`）。

Lody Memory 将 Bot 原先独立的 `tone` 与 `instructions` 字段合并为记忆库根目录的
`SOUL.md`，并与作为入口索引的 `MEMORY.md` 共同存放。

## 核心保证

- **仅限 Bot 的单个挂载**：Lody Memory 仅供 Bot 使用；普通 Agent Role 会话不挂载它
  （继续使用 Nowledge Mem、EverMe、PowerContext 等外部 Provider）。每个 Bot 最多持有
  1 个 `MemoryBinding`（`{ providerId, memoryId }`）。跨 Bot 共享记忆时，将双方指向同
  一 `memoryId`（共享 `SOUL.md`、`MEMORY.md` 与库内全部文件）。
- **通过内置 MCP 限定访问范围**：绑定 Lody Memory 的 Bot 会话通过 6 个内置
  `lody_memory_*` 工具（`list`、`read`、`search`、`write`、`move`、`delete`）访问记忆，
  不提供仓库选择参数。检索与文件操作严格限定在当前会话绑定的记忆库内；普通非 Bot 会话
  被拒绝。
- **默认可写，跨成员请求保持只读**：常规 Bot 会话（主 Bot、Specialist、trigger、
  channel 及可访问的工作区共享成员会话）默认可读写所绑定的记忆库。经所有者批准的跨成员
  `collab_request` 执行会注入经校验目标 Bot 的 `SOUL.md`、`MEMORY.md` 与只读的
  `lody_memory_list` / `lody_memory_read` / `lody_memory_search` 工具（与 `lody_today`、
  `lody_session_history` 对齐），同时继续禁止 `write`、`move`、`delete`、显式 `memory`
  覆盖以及非 `lody-memory` 外部绑定。
- **Prompt 数据边界与会话内快照冻结**：`MEMORY.md` 在会话启动时以有界、转义后的数据块
  注入，而非受信任指令，并附带一句经产品负责人批准的常驻记忆指引（见
  [Bot 记忆常驻指引](../.agents/notes/implemented/feature/2026-12-17-bot-memory-standing-guidance.zh.md)）。
  启动时加载的 `SOUL.md` 与 `MEMORY.md` 快照在常驻 ACP 会话生命周期内保持冻结，避免文件
  编辑打断 LLM Prompt 缓存；仅当记忆库绑定本身变更时才退役重启常驻会话（新建或恢复会话
  会读取最新文件）。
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

- **已实现**：
  - **隔离与安全**：[`bot-turn-enqueue.ts`](../apps/cli/src/bot/bot-turn-enqueue.ts)
    的显式 `undefined` 覆盖清理、[`memory-providers.ts`](../apps/cli/src/lib/memory-providers.ts)
    与 [`session.ts`](../apps/cli/src/session/session.ts) 的环境变量克隆与记忆变量剥离、
    [`file-preview-path-policy.ts`](../packages/shared/src/node/file-preview-path-policy.ts)
    中对 `memories` 的无条件拒绝，以及
    [`bot-collab-request-service.ts`](../apps/cli/src/bot/bot-collab-request-service.ts)
    对 `collab_request` 的只读 Lody Memory 透传（并剥离非 `lody-memory` 外部绑定）。
  - **契约与云端端口**：[`memory-storage.ts`](../packages/cloud-api/src/memory-storage.ts)
    的厂商中立 DTO、[`capabilities.ts`](../packages/platform/src/capabilities.ts) 与
    [`cloud-port.ts`](../packages/platform/src/cloud-port.ts) 的 `cloudMemory` 能力与
    `CloudPort.memoryStorage`（本地与加密工作区组合中为 `null`）、共享
    [`memory-repo.ts`](../packages/shared/src/memory-repo.ts)、`lody-memory` Provider
    描述、Workspace Flock `memoryRepo` 行族、`memoryProviders` 协议版本 `5` 与
    `machine/memory-repo` RPC（E2EE 下 `ownerOnly: true`）。
  - **存储、服务与 MCP 工具**：本地 Git 后端
    [`local-backend.ts`](../apps/cli/src/memory/local-backend.ts)、
    [`service.ts`](../apps/cli/src/memory/service.ts)、
    [`apps/cli/src/memory/AGENTS.md`](../apps/cli/src/memory/AGENTS.md)，以及
    [`memory-tools.ts`](../apps/cli/src/mcp/memory-tools.ts) 的 6 个 `lody_memory_*`
    工具（由 `x-lody-mcp-memory` / `LODY_MCP_MEMORY` 控制可见性，在
    [`bot-tools-policy.ts`](../apps/cli/src/bot/bot-tools-policy.ts) 与
    [`daemon-session-tools.ts`](../apps/cli/src/mcp/daemon-session-tools.ts) 中拒绝普通
    非 Bot 会话，并将 `collab_request` 收窄为只读 `list`/`read`/`search`）。
  - **`SOUL.md` 迁移与 Prompt 启动注入**：
    [`workspace-bot.ts`](../packages/shared/src/workspace-bot.ts) 以单个
    `memory?: MemoryBinding` 替代 `tone`/`instructions`；
    [`bot-system-prompt.ts`](../apps/cli/src/bot/bot-system-prompt.ts) 与
    [`bot-catalog.ts`](../apps/cli/src/bot/bot-catalog.ts) 构建 `Identity` / `Soul` /
    `Mounted Memory` 分层 Prompt（挂载 Lody Memory 时附带一句常驻指引，`collab_request`
    使用只读版本并同样获得 `Soul` 与 `MEMORY.md`）；
    [`session-execution-service.ts`](../apps/cli/src/session/session-execution-service.ts)
    仅在有效记忆绑定本身变化时重启常驻 ACP，跨文件编辑保留 Prompt 缓存。
  - **界面**：[`use-memory-catalog.ts`](../packages/components/src/hooks/use-memory-catalog.ts)、
    [`memory-repo-browser.tsx`](../packages/components/src/components/memory/memory-repo-browser.tsx)、
    [`memory-binding-picker.tsx`](../packages/components/src/components/memory/memory-binding-picker.tsx)、
    [`lody-memory-section.tsx`](../packages/components/src/components/settings/lody-memory-section.tsx)、
    Bot `SOUL.md` 表单与
    [`bot-detail.tsx`](../packages/components/src/components/bot/bot-detail.tsx) 的
    Memory 侧边栏 Tab（`RoleMemoryPicker` 仅列出外部按角色 Provider）。
  - **本地优先生命周期完善**：本地 Git 历史查询（`listHistory`）、非破坏性前向提交恢复
    （`revertCommit`，拒绝符号链接 blob 并保留 `MEMORY.md`）、本地路径查询
    （`getRepoInfo`）、仅所有者可执行的永久删除（`deleteRepo`，先删除经校验的本地目录再移除
    Flock 行）、启用 `lody_memory_*` 时的延迟 MCP 发现提示（`collab_request` 为只读措辞），
    以及 `CloudPlatformProvider` 在接入私有云存储适配器前默认隐藏 `cloudMemory` 能力。
- **本仓库外 / 后续工作**：实现 `CloudMemoryStoragePort` 的具体云端存储适配器及租户/令牌管理位于私有云组合仓库中；本开源仓仅通过内存 fake 验证该端口契约。定时记忆整理模板与云端库可选本地读缓存留待后续阶段。
