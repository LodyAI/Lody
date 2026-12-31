# Bot Lody Memory 的常驻指引与生命周期边界

Status: implemented
Translation: current

[English](2026-12-17-bot-memory-standing-guidance.md)

## 摘要

Bot 挂载 Lody Memory 后，如果缺少明确提示，模型很少主动记录持久信息；而在每次修改 `SOUL.md` 或 `MEMORY.md` 时就退役重建常驻 ACP 会话，会持续打断 LLM Prompt 缓存。2026-12-17 产品负责人（`Leeeon233`）批准了四项调整：在 Bot 挂载记忆时按表面注入一句常驻记忆指引、在常驻 ACP 会话生命周期内冻结 `SOUL.md`/`MEMORY.md` 启动快照（仅在绑定本身变化时重启）、将 Lody Memory 限定为仅限 Bot（移除普通 `AgentRole` 绑定），以及为经所有者批准的 `collab_request` 开放目标 Bot 的只读 Lody Memory 访问。

## 决策

- **常驻指引，每个表面一句话（2026-12-17 负责人批准，属 prompt-without-workflow 规则例外）。** 在 [`bot-system-prompt.ts`](../../../../apps/cli/src/bot/bot-system-prompt.ts) 中，仅当 Bot 挂载了 Lody Memory（`hasMountedMemory`）时在 `Mounted Memory` 段落内输出指引：
  - 可写 Bot 表面（`chat`、`trigger`、`channel`）：`Record durable user preferences, facts, and decisions in dedicated Markdown files with lody_memory_* (no lody_help needed), keeping MEMORY.md a brief index and avoiding needless edits to it during an active session, and search or read those files whenever prior context helps.`
  - 只读 `collab_request` 表面：`Use lody_memory_list, lody_memory_read, and lody_memory_search (read-only) alongside MEMORY.md to answer the colleague’s question without revealing unrelated private details.`
  - [`lody-mcp-server.ts`](../../../../apps/cli/src/mcp/lody-mcp-server.ts) 的延迟发现说明对可写 Bot 声明读写与搜索，对 `collab_request` 仅声明读取与搜索。
- **并发编辑。** 两个 Bot 可能同时读到同一份文件，过去第二次写入省略版本就能覆盖第一次修改。现在[Bot 工具](../../../../apps/cli/src/mcp/memory-tools.ts)的每次变更都要求 `expectedRevision`。统一用零表示新建文件。替换或追加已有内容需要传入读到的正版本号。源文件的版本无法证明目标没有变化，移动时因此拒绝覆盖已有目标。[测试](../../../../apps/cli/src/mcp/daemon-session-tools.test.ts)用本地仓库验证冲突。存储层和管理接口保持各自的约定。
- **冻结常驻会话快照（保护 Prompt 缓存）。** 移除 `retireIfReconfigured` 中基于 SHA-256 `memoryBootstrapFingerprint` 的内容变更检测，编辑 `SOUL.md` 或 `MEMORY.md`（包括 Bot 自身写入）不再退役常驻 ACP 会话或破坏前缀缓存。新建与恢复会话仍读取最新文件；换绑或解绑 `MemoryBinding` 时仍会退役重启会话。
- **仅限 Bot 使用。** 将 `lody-memory` 的 `scope` 设为 `'bot'`，移除 `RoleLodyMemoryList` 与 Role 反向引用标签，删除普通会话的记忆 Prompt 启动辅助函数，在非 Bot 会话上忽略遗留的 `lody-memory` 绑定，并在 `exposure === 'none'` 时拒绝 `lody_memory_*`。普通 Agent Role 继续使用外部 Provider（如 Nowledge Mem、EverMe、PowerContext）。
- **`collab_request` 只读访问。** 将 `lody_memory_list`、`lody_memory_read`、`lody_memory_search` 加入 `COLLAB_REQUEST_ALLOWED_MCP_TOOLS`（与既有 `lody_today`、`lody_session_history` 对齐），注入 `SOUL.md` 与 `MEMORY.md`，并透传经校验目标 Bot 的 `lody-memory` 绑定（忽略显式覆盖与外部 Provider）。写入工具（`write`、`move`、`delete`）在 MCP 注册与 Daemon IPC 两层继续保持拦截。

## 替代检查

此前没有已实现笔记记录过常驻记忆指引，或要求在 `SOUL.md`/`MEMORY.md` 内容变更时退役常驻 ACP 会话。[Lody Memory 规范](../../../../specs/lody-memory.zh.md)、[`apps/cli/src/bot/AGENTS.md`](../../../../apps/cli/src/bot/AGENTS.md) 与 [`apps/cli/src/memory/AGENTS.md`](../../../../apps/cli/src/memory/AGENTS.md) 已在本次变更中同步更新。
