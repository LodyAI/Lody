# 为另一台机器登录 MCP 服务

Status: proposed
Translation: current
Language: [English](2026-12-17-mcp-remote-machine-authorization.md)

## 摘要

MCP 设置现在按机器显示可用性，但登录仍只能在当前窗口所在的机器上完成：在 Mac 上选了某个服务的用户，无法替远程机器（例如云上的 Rust 守护进程）授权，而 Mac 的 OAuth 凭据也不属于那台机器。因此设置页给出要在那台机器上运行的 `lody mcp auth login|token <entry> --workspace <id>` 命令，但只在那台机器的守护进程声明支持该命令时才给出（Rust 守护进程不支持）。本文提议一种由目标机器发起、凭据始终留在目标机器上的授权流程，并列出实现前需要决定的问题。本文内容均未实现、未验证。

## 为什么保留现有边界

[本地 MCP 凭据](../../implemented/architecture/2026-10-26-mcp-oauth-local-credentials.zh.md)把每条记录绑定到执行机器、工作区、本地账户、条目和连接；共享契约禁止为认证配置或令牌添加工作区或远程 RPC 回退。把 Mac 浏览器的结果或令牌转发给另一台机器，会让凭据越过这条边界，也会让能访问中转的人在不属于自己的机器上植入登录。本次设置改动没有放松这一点：远程机器只显示命令，不属于查看者的机器显示"无法确认身份"，而不是任何登录状态。

## 提议的流程

1. 查看者通过经所有者验证的通道，请目标机器为某个条目发起授权。目标机器生成授权尝试、PKCE verifier 和 state，只返回授权链接。
2. Mac 在浏览器中打开该链接。回调落在目标机器控制的地址上（目标机器的 loopback 从 Mac 访问不到，所以需要中转回调或 device-code 授权）。
3. 只有目标机器交换授权码。授权尝试绑定账户、机器、工作区、条目和连接指纹，有过期时间且只能使用一次。Mac 看不到授权码交换，也看不到令牌。
4. 目标机器发布新的 `mcpReadiness` 行；界面从这一行得知结果，而不是从携带凭据状态的回复中得知。

## 需要决定的问题

- 回调传输方式：经 Lody 服务中转回调，还是只支持 device-code 授权（很多 MCP 服务不提供 device code）。
- 在普通工作区和加密工作区中由哪个通道接受发起请求，以及是否仅限所有者（提议：仅限所有者，与 `E2EE_RPC_POLICIES` 的 `ownerOnly` 一致）。
- 授权尝试的重放和过期限制，以及如何隔离已取消的尝试。

## 发现的其他缺口

- Rust 守护进程既不声明 `mcpToolDiscovery` 也不声明 `mcpLocalAuthentication`，不发布 `mcpReadiness` 行，也没有 `lody mcp auth` 命令，所以这些机器显示"暂时无法确认"且不给登录命令；定时任务在它上面不能显式选择 MCP（`schedules` v3）。它确实会用它自己机器上的凭据挂载已选服务（`apps/cli-rs/crates/runtime/src/mcp_mounts.rs`）。
- 没有结构化的、按回合的"已选但未挂载"信号。Node CLI 在 ACP 会话建立时，若已选服务无法解析或准备，会写一条 `source: 'configWarning'` 的 `agent_warning` 提示；其内容是英文文本（`formatMcpResolutionProblem`），不带可机读的服务 id 或原因，且针对会话建立而非每个回合。Rust 守护进程只写日志（`tracing::warn!`），包括拒绝未验证同步回合的选择时。界面不解析文本。要补上，需要两个守护进程都写一条结构化提示，例如 `{ turnId, mcpServerId, reason }`，原因取自封闭集合（需要登录、已过期、回合未验证、缺环境变量、连接无效、传输不支持、目录不可用），且不含 URL、请求头或值。
- 被问到有哪些 MCP 服务时，Agent 还无法区分"默认关闭"、"未选中"和"已选中但未挂载"。
- "无法确认身份"只根据机器所有权推断，没有按条目的身份证明。

## 验证

提议的流程没有任何验证。它所依赖的设置行为由 `packages/components/tests/mcp-setting.test.tsx` 固定，发送前提示由 `packages/components/tests/session-chat-input-submission.test.tsx` 固定，各状态由 `packages/components/src/stories/McpMachineReadiness.stories.tsx` 展示。
