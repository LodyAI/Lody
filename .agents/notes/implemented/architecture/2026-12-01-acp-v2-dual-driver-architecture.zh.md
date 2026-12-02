# ACP v2 原生领域核心与双协议驱动架构

Status: implemented
Translation: current

[English](2026-12-01-acp-v2-dual-driver-architecture.md)

## 摘要

ACP v2（`@agentclientprotocol/sdk` `^2.12.0`）以异步 `SubmissionOutcome` 提交回执、显式 `state_update` 活动状态机、三态实体更新、子会话 `subagent_update` 拓扑、无副作用 `session/options` 探测以及 `mcp/message` 通道取代了 V1 阻塞整轮的 `session/prompt`、扁平 `sessionUpdate` 联合体与临时扩展钩子。Lody 没有在 `AgentClient` 和会话编排层散落 `if (protocolVersion === 2)` 分支，而是将内部基线反转为零 SDK 依赖的 V2 语义领域模型（`@lody/shared/agent-domain`），下接原生 Effect v4 的 `AgentSessionRuntime` 以及位于 `apps/cli/src/agent/drivers/` 下的独立 V2/V1 协议驱动。能力端口严格按握手声明的优先级组装（`P1` V2 稳定基线 > `P2` V2 能力门控特性 > `P3` `acp-extension-core` 扩展兜底），纯 V1 Agent 则通过上浮映射零回退接入同一领域模型。在完整的 L4/L5 Effect 会话所有权迁移完成前，上层 `SessionExecutionService` 与 `AgentClient` 仍通过 `AgentSessionRuntimeLegacy` 门面桥接；同时将 V2 握手能力声明视为权威契约，不做运行时 `-32601` 静默回退猜测。

## 问题

Lody 原有的 ACP 客户端将 `@agentclientprotocol/sdk` v1 线级类型直接耦合进 `AgentClient`、`SessionExecutionService`、历史回放、能力探测与共享 CRDT 投影，并依赖自定义 `_lody/*` JSON-RPC 扩展与各 Provider 特判补齐 V1 协议空白（中途插话 steer、会话归档、按轮次分叉、子代理树、会话活动状态与配额查询）。若通过将 V2 通知降级为 V1 DTO 或在 `AgentClient` 内原地分支来接入 ACP v2，会丢失 V2 权威的提交回执（`inserted`、`rejected_before_insert`、`transport_ambiguous`）、三态清空/保持/覆写更新、`cursorId` 分叉锚点、`state_update.background` 后台存活引用与 `replay_complete` 边界，并把 V1 的历史兼容特判污染到 V2 路径中。

## 决策

- **零 SDK 依赖的 V2 语义领域核心（`packages/shared/src/agent-domain/`）**：`AcpEntityStore` 以品牌化 `AgentWireSessionId`、可辨识领域联合体、共享 `packages/shared/src/acp/tool-call-history.ts` 的流式 UTF-8 终端解码与安全尾部截断、无序用户回显去重及私有 `cursorId` 索引（经 `resolveForkCursorId` 查询）维护消息、工具调用、终端、计划、上下文压缩与子代理状态，禁止导入 `@agentclientprotocol/sdk` 或 `acp-extension-core`。
- **原生 Effect v4 L3 运行时（`apps/cli/src/agent/runtime/`）**：`AgentSessionRuntime`（`session-runtime.ts`）管理单会话 `AcpEntityStore` 状态、去重的 `SubscriptionRef<SessionActivitySnapshot>` 状态流、原子 `RuntimeLifecycleState`（`Open -> Closing -> Closed`）「先唤醒再等待」关闭顺序、单活跃回合 `ForegroundTurnState`（基于 `Deferred` 且错误联合体封闭的 `submitForegroundTurn`）、`waitForAvailableCommands`，以及基于 `Clock` 的操作超时告警与线性传输重试，契合[回合与 ACP 进程所有权设计](../../proposed/architecture/2026-09-27-effect-turn-execution-and-acp-process-ownership.zh.md)。`AgentSessionRuntimeLegacy`（`legacy-facade.ts`）是供 `AgentClient` 消费的唯一 `ManagedRuntime` 桥接入口，由 `Session.terminateOnce()`、`createAcpClient` 启动失败清理及 `shutdownLocalAcpAgent` 统一收尾释放。
- **1-RTT 可拆卸流阀门协商（`apps/cli/src/agent/drivers/negotiate-connection.ts`）**：`negotiateWireDriverOnStream` 在子进程 stdio `Stream` 外包裹可拆卸代理，透传调用方 `AbortSignal` 并在非降级错误或取消时干净解绑阀门并关闭 V2 连接；握手时优先发送 `initialize({ protocolVersion: 2 })` 并校验 V2 必填的 `InitializeResponse.info`；若 V1 对端返回 `{ protocolVersion: 1 }`、原样回显 `protocolVersion` 但缺少 V2 `info`，或返回 `-32022` / `-32602` 错误，阀门在不关闭底层 stdio 的前提下解绑并复用同一子进程完成 V1 握手（仅在对端主动断开时重新拉起 V1 进程）。`ProtocolVersionCacheStore` 按 `(agentIdentityKey, versionKey)` 缓存协商结果，使已知 V1 版本后续连接保持 1 RTT 并在二进制升级后自动重探 V2；无会话一次性操作复用 `withStandaloneNegotiatedConnection`。
- **严格的 P1 > P2 > P3 能力端口路由（`drivers/v2/v2-ports.ts`、`drivers/v1/v1-ports.ts`、`drivers/extensions/lody-extension-ports.ts`）**：各驱动依据握手声明一次性绑定重叠能力端口，并通过 `assembleLodyExtensionPorts` 组合 Lody 独有端口：
  - **P1（V2 基线）**：异步 `session/prompt` 与带 `idempotencyKey` 的中途 `steer`、`session/resume`（`replayFrom`）、`session/list`、`session/close`、`$/cancel_request`、结构化 `request_permission` 主体与 `elicitation/create`。
  - **P2（V2 能力门控）**：无副作用 `session/options` 能力探测（对声明该能力的 V2 Agent 免去 `session/new` 临时会话创建，与[探测工作目录隔离](../bug-fix/2026-10-25-acp-probe-workdir.zh.md)互补）、带 `cursorId` 的 `session/fork`、`session/archive` / `session/unarchive` 与 `session/list({ archived })`（如[会话归档同步提案](../../proposed/feature/2026-11-03-agent-session-archive.zh.md)所述，在 V2 Agent 上优先替代 P3 归档扩展）、`session/set_title`（[会话标题能力](../feature/2026-09-24-acp-session-title-capability.zh.md)）、`auth/login` 与请求作用域表单问询（[提前展示登录方式](../architecture/2026-10-31-acp-advertised-auth-methods.zh.md)）、Agent Skills `{ type: 'skill', name }` 内容块以及 `mcp/message`。
  - **P3（`acp-extension-core` 兜底与 Lody 独有能力）**：`drivers/extensions/lody-meta-codec.ts` 在 V2 下使用反向域名顶层键（`ai.lody/<feature>`）编码 `_meta`，防止 V2 顶层键合并覆盖相邻字段，同时继续承载 Lody 独有能力（`goal`、`rateLimits`、`worktreeProject`、`usageLedger`）。共享纯编解码集中在 `drivers/shared/wire-codecs.ts`，过渡期 V2-to-V1 历史兼容投影隔离在 `drivers/v2/v2-legacy-compat.ts`。
- **进程外 `mcp/message` HTTP 桥接（`apps/cli/src/agent/drivers/v2/mcp-over-acp-bridge.ts`）**：当受沙箱限制的 V2 Agent 声明 `mcpTransports.acp` 时，`V2ProtocolDriver` 将入站 `mcp/message` JSON-RPC 请求及通过 `response.body.getReader()` 增量流式读取的 SSE 通知携带会话/工作区准入请求头经本地回环 HTTP 转发至独立的 `lody-mcp-http-host`，严格保持「不在 daemon 进程内直接执行 MCP 工具」的故障隔离边界。
- **V1 特判隔离与静态 AST 边界守卫（`scripts/check-acp-architecture-boundary.mjs`）**：V1 专属的 Provider 兼容特判全部隔离在 `drivers/v1/quirks/v1-provider-quirks.ts` 内，`drivers/v2/` 保持 100% Provider 中立，`drivers/v1/` 强制使用 `@agentclientprotocol/sdk/unstable`（禁止根入口），`session/` 与 `lib/` 通过 `drivers/protocol-driver.ts` 引用过渡期边界类型而不直接依赖 `@agentclientprotocol/sdk`。

### 拒绝的替代方案

- **在 `AgentClient` 内散落 `if (isV2)` 并将 V2 通知降级为 V1 DTO**：会丢失 V2 `SubmissionOutcome` 入队前拒绝语义、字段清空、`cursorId` 锚点与 `state_update.background`，且使 V1 特判泄漏到 V2 执行链路。
- **运行时捕获 `-32601 Method not found` 从 P1/P2 自动回退到 P3**：会掩盖 V2 适配器残缺的能力声明，并在会话中途引入状态不明的重试与部分副作用；`initialize` 握手声明应保持为唯一契约。
- **在 daemon 进程内直接处理 `mcp/message` 工具调用**：破坏 ACP 传输层与 Lody MCP 工具执行之间的故障隔离边界。

## 影响与验证

`SessionExecutionService` 通过 `getSubmissionOutcomeFromError(cause)`（`legacy-facade.ts`）直接从类型化错误识别提交结果，将可证明的入队前拒绝（`rejected_before_insert`，保持传输健康并在 `-32000` 时抛出 `AcpAuthenticationRequiredError`）与传输中断导致的状态未决（`transport_ambiguous`）区分开来，同时为旧版 V1 handoff steer 适配器保留 `pendingHandoffSteerOutcome`。前端输入栏的本地 `$skill` 目录扫描（`useProjectSkills`）保持不变；在 V2 会话中，当前缀 `/skill-name` 命中已声明为 `kind: 'skill'` 的命令时，客户端自动将其编码为 `{ type: 'skill', name }` 内容块发送。

行为与架构边界验证：

- `packages/shared/tests/acp-history-apply.test.ts` 锁定 `AcpEntityStore` 的清空/保持/覆写语义、流式 UTF-8 终端解码与尾部截断、无序用户回显抑制、递归回放与游标清理以及 CRDT 历史应用。
- `apps/cli/src/agent/runtime/session-runtime.test.ts` 锁定基于 `TestClock` 的超时告警与传输重试、`SubscriptionRef` 状态去重、原子「先唤醒再等待」关闭，以及 `submitForegroundTurn` 的零分片快速 `idle` 竞态、单活跃回合约束、`SubmissionOutcome` 错误分类与 `abortActiveTurns` 唤醒。
- `apps/cli/src/agent/drivers/v2/v2-driver.test.ts` 与 `apps/cli/src/agent/acp-authentication.test.ts` 基于真实 `@agentclientprotocol/sdk` V2、V1 与 `agentProtocolRouter()` 内存双工流验证 1-RTT 协商、V1 降级、`ProtocolVersionCacheStore`、`session/options` 无副作用探测、`session/resume` 历史回放、P1/P2/P3 重叠能力路由、`auth/login` + `elicitation/create` 取消、进程外 `mcp/message` 桥接及提交回执时序。
- `scripts/check-acp-architecture-boundary.mjs`（接入 `scripts/run-boundary-checks.mjs`）静态校验领域层纯洁性、L3 Effect v4 运行时 AST 约束、V2 驱动 Provider 中立性、V1 `/unstable` 入口约束与 SDK 导入白名单棘轮。

验证限制：当前 V2 线级测试均基于内存双工流上的 `@agentclientprotocol/sdk` v2 Agent 与本地回环 HTTP 宿主运行；针对外部生产级 V2 Agent 独立二进制的端到端验收以及 `SessionExecutionService` 完整的 L4/L5 Effect 迁移属于后续独立工作。
