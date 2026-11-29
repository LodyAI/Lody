# MCP 边界无状态实体选择器解析与有界候选提示

Status: implemented
Translation: current

[English](2026-11-29-mcp-entity-selector-resolution.md)

## 摘要

会话提及、Agent Role 提及、机器标识、Agent 配置、本地项目与工作区 MCP 服务均使用 36 位 UUID，模型在转抄到工具参数时偶有单字符拼写错误。`lody_session_*`、`lody_catalog` 与 CLI `session` 命令现已在接收边界（`apps/cli/src/mcp/entity-selector.ts`）无状态地将已提交 Turn 的 `MessageTextSpan` 标签、唯一 `@slug`、目标别名、名称与 4–35 位短 ID 前缀解析为规范 UUID，再进入 `LodyOperationStore` 指纹与 Loro 持久化；遇到歧义或错字时在授权可见范围内返回 `Did you mean` 候选并失败关闭。

## 决策与验证

- **无状态边界解析与鉴权隔离。** 按精确 ID/URI、驱动及近期用户 Turn 的 `MessageTextSpan`、可见范围内的唯一 `@slug`/别名/名称、唯一短 ID 前缀依次解析。候选与 `Did you mean` 提示均经 `canReadAgentRole`、目标机器访问权及纯本地会话可见性判定（`canSuggestSession`）过滤；`lody_schedule` 与 `lody_agent_role` 编辑保持不变。
- **规范化幂等 Operation。** `lody_session_create`（`onResolvedTargets`）与 `lody_session_chat` 落盘规范 UUID，使用原选择器或规范 ID 重试均命中同一记录；冷 MCP 目录在未解析名称下先返回可重试的 `SYNC_UNAVAILABLE`。已在 [daemon-session-tools.test.ts](../../../../apps/cli/src/mcp/daemon-session-tools.test.ts) 中覆盖验证。
