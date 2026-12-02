# MCP 创建时标题、agent 配置歧义与机器列表

Status: implemented
Translation: current

[English](2026-12-01-mcp-create-and-catalog-readability.md)

## 摘要

使用反馈和维护者自己的一次委派中暴露出三处 MCP 小问题。单条 `lody_session_create` 无法给 Session 起名，Agent 只能猜测去用仅批量模式有效的 `label`，结果得到一个笼统的校验错误。agent 配置有歧义时，报错要求传 CLI 参数 `--agent-config`，并且只按名称列出所有配置，五个 `Claude Code` 无从区分。`lody_catalog` 的 `machines` 每台机器返回约 2 KB 的协议能力，还附带恢复时间早已过去的额度窗口。现在 create 接受 `title`；歧义报错写明 `agentConfigId`，并把候选按在该机器上最近一次运行的时间排序；`machines` 默认不返回协议能力，并略去已过期的窗口。删除过期额度记录的工作推迟处理。

## 决定

- **创建时的 `title`。** 单条模式和批量 item 都接受 `title`（最多 200 字符）。它写入冻结的规范命令，因此重试和 daemon 恢复都会使用同一个名称。它沿用现有 CLI `--title` 的路径，即 `titleSource: 'user'`，和 rename 一样，自动生成的标题不会覆盖它（[标题归属](../architecture/2026-09-08-acp-owned-session-titles.zh.md)）。虽然是 Agent 写入的，来源仍记为用户，与 rename 保持一致；以后若要区分 Agent 起的名和用户起的名，需要两处一起改。
- **`label` 仍只是结果标签。** 没有让单条模式接受 `label`，也没有把它当作标题：前者会让 Agent 以为自己已经起了名，实际却没有；后者会让现有批量调用方的 Session 被重命名为他们的简短标签。单条 create 传入 `label` 时，会得到一条提示改用 `title` 的校验错误。
- **agent 配置歧义。** `AgentConfigAmbiguousError` 携带候选列表。MCP 边界将其呈现为 `AGENT_CONFIG_AMBIGUOUS`（批量 item 中为 `INVALID_ITEM`），写明 `agentConfigId`，列出在目标机器上最近运行过的五个候选，每个带上 id、名称、描述、品牌、模型和最近运行时间，其余候选指向 `lody_catalog` 的 `agent_configs`。“运行过”指该机器上有一个 Session 的 agent 回复过（`lastModel` 已设置），因此已配置但未登录的账号会排在能用的账号之后。仍然报错，而不是替用户选最近使用的配置：显式选择必须保持严格，猜错会用掉另一个账号的额度。CLI 的措辞不变。
- **机器列表。** `protocolCapabilities` 用于客户端与 daemon 之间的协议协商，因此给 Agent 的列表默认不返回，传 `verbose` 时才返回（CLI 会传）。恢复时间已过的额度窗口不再代表当前用量，因此不列出。

## 调查结论与推迟的工作

每个额度 key（`agentConfigId`、`cliType`、`limitId`）只保存最新一份快照，旧的恢复时间不会累积。过期窗口有两个来源：引入按配置区分的 key 之前写入的记录，当前版本既不会覆盖也没有任何逻辑删除它们；以及之后再没用过的配置留下的快照。由于列表先按用量排序再取前 20 个窗口，用量高的过期记录会排在前面。额度耗尽的判断不受影响，因为 `agentConfigQuotaResetAt` 只看未来的恢复时间。删除这些过期记录推迟处理：这是一次会同步到所有客户端的 CRDT 删除，而较旧的桌面端和移动端额度界面可能仍在读取这些旧记录。

## 验证

- `apps/cli/src/mcp/lody-mcp-server.test.ts`：两种模式下都接受 `title` 并受长度限制；单条模式的 `label` 提示；`title` 进入规范命令和创建参数；候选排序与 MCP 歧义回复。
- `apps/cli/src/lib/resource-discovery.test.ts`：使用注入的时钟，过期窗口被略去，协议能力只在 `verbose` 时出现。
- 未验证：带标题的 create 在 daemon 恢复路径上的端到端行为。`materializeOperationTarget` 会从规范命令读取 `title`，但没有测试覆盖这条路径。
