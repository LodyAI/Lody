# Workspace 多 Bot 协作规范

Status: draft
Translation: current

[English](bot-workspace-collaboration.md)

## 场景

在[项目协同模式](project-coordinator-mode.zh.md)中，单个主协同会话负责为单名用户编排子任务会话。进入多人团队工作区后，单人单 Bot 架构在三个场景下不再足够：

1. **成员级私人助手（`Primary Bot` / 主 Bot）**：工作区中每个成员都拥有一个自己命名、可被 `@mention` 的主 Bot（例如 `@Zelda`、`@Neo`），作为本人的统一收件箱与对外代表。团队成员可以直接 `@` 其他成员的主 Bot 来发送提醒、询问对方过往共享工作的实现细节，或流转跨职能制品（例如产品经理将 PRD 与决策背景交给开发的主 Bot，设计师将设计规范交给前端的主 Bot），且各方全程只在**各自与自己主 Bot 的私聊**中交互，不强行建立共享群聊。
2. **跨成员、跨机器的安全代理执行**：团队中敏感凭据、发版签名密钥、生产部署权限或受限环境往往只存在于特定成员的机器或 Bot 上。没有该权限的成员需要向拥有权限的成员的 Bot 提交执行申请；经对方主人明确审批后，由**对方 Bot 在对方本机执行**并只回传结果，凭据永不离开宿主机器。
3. **任意多个专职职能 Bot（`Specialist Bot`）**：除主 Bot 外，每个成员还可按职责创建任意多个专职 Bot（如 Issue 巡检、舆情监控、发版任务等），各自隔离上下文并独立挂载连接器、Skills 与 MCP。主 Bot 可将对口任务派发给本人的职能 Bot 并收回执；主人也可按需将某个职能 Bot 设为团队公开，允许其他成员直接 `@mention`。

## 范围与既有概念边界

- **`Agent Role` 保留为纯 Worker 角色**：[Agent Role](agent-role-mentions.md) 仅作为无状态、可复用的执行工种预设（绑定目标机器、模型参数与基础提示词）。人类与各类 Bot 均通过选用 `Agent Role` 来派发具体干活的子对话，Bot 不替代也不与 `Agent Role` 合并。
- **复用既有执行与连接器底座**：每个 Bot 拥有一条专属私聊入口（`homeSessionId`）。将现有协同引擎从“单工作区唯一主 Bot”去单例化并按 `botId` 绑定后，每个 Bot 天然复用[项目协同模式](project-coordinator-mode.zh.md)（`WorkItem`、`Project Store`、`Operation`、子对话存活哨兵、审批卡片）与[协同连接器触发](coordinator-connector-triggers.zh.md)（右侧栏连接器 Tab、定时任务、GitHub 等插件）。
- **本规范明确不包含的范围**：
  - **Bot 持久化记忆系统**：将通过 Drive9 的 Markdown 文件能力单独构建，不在本规范中建模；后续接入时按 `botId` 挂载并受下文权限闸门约束。
  - **主动式遗忘分支 / 空闲停滞唤醒**：待多 Bot 实体、跨 Bot 信封与权限闸门底座完成后再叠加。

## 架构：三个最小原子能力

单人多 Bot 编排与跨成员多 Bot 协作全部由 **3 个互相正交的原子能力** 组合而成，直接架在 Lody 既有的会话、附件、连接器与 `Agent Role` 执行底座之上：

```mermaid
flowchart LR
  subgraph Primitives["新增的 3 个原子能力"]
    P1["1. Bot 实体与目录\nbotId · owner · 主/职能\n私密/公开 · homeSessionId · 能力引用"]
    P2["2. Bot 间信封\nfromBot -> toBot · expectReply\n正文 + 附件引用 · hopCount"]
    P3["3. 权限闸门\n自动放行 / 需主人审批 / 拒绝\n(宿主代码强约束, 凭据不出本机)"]
  end

  subgraph Reused["复用的 Lody 现有底座"]
    R1["Agent Role (Worker)\nSkills · MCP · Connectors"]
    R2["Session · Operation · WorkItem\n存活哨兵 · 审批卡 · 附件中转"]
  end

  P1 -->|"解析 @mention 与归属"| P2
  P2 -->|"入站必经评估"| P3
  P1 -. "按 ID 引用挂载" .-> R1
  P1 -. "锚定 homeSessionId" .-> R2
  P3 -->|"放行 / 主人批准后"| R2
```

### 1. `Bot` 实体与工作区目录（Bot Directory）

将 Bot 从单条 `SessionMeta` 上的附带标记升格为工作区级一等注册对象（沿用 `ScheduleRegistry` 的工作区 Flock 注册表模式，不存储任何密钥或本机文件系统路径）：

- **身份**：`botId`、`ownerUserId`、`kind`（`'primary' | 'specialist'`）、`name`、`handle`（`@mention` 标识）与 `avatar`。
- **可见性**：`visibility`（`'private' | 'workspace'`）。
  - 每名成员在每个工作区最多拥有 1 个活跃的 `primary` 主 Bot，默认 `visibility: 'workspace'`，允许团队成员 `@mention`。
  - 每名成员可创建任意多个 `specialist` 职能 Bot，默认 `visibility: 'private'`（仅本人及本人的其他 Bot 可达），主人可显式公开为 `visibility: 'workspace'` 供团队直接 `@mention`。
- **执行锚点**：`homeSessionId`（主人与该 Bot 的专属私聊）、`machineId` 与 `agentConfigId`。
- **能力挂载（仅保存 ID 引用）**：`skillIds[]`、`mcpServerIds[]`、`defaultWorkerRoleIds[]`（派发任务时偏好的 `Agent Role` Worker），以及绑定在 `homeSessionId` 上的 Connectors。
- **权限策略**：`authorityPolicy`（约束非 Owner 调用方的默认保守策略）。
- **归属保证**：仅 `ownerUserId` 可修改该 Bot 的身份、公开性、能力挂载与权限策略。

### 2. `Bot Envelope`（统一的跨 Bot 异步信封协议）

任意两个 Bot 之间的交互——无论是**本人内部**（`主 Bot ↔ 职能 Bot`）还是**跨成员**（`成员 A 的 Bot ↔ 成员 B 的 Bot`）——统一走同一种持久化异步请求-回执信封，不按业务场景堆砌多套协议：

- **寻址与可信发送者**：`envelopeId`、`correlationId`、`fromBotId`、`toBotId` 与宿主校验后的 `senderUserId`（来自已认证主体/设备，绝不轻信模型输出文本）。
- **交互语义**：
  - `expectReply: false`：单向投递（提醒、状态同步）。
  - `expectReply: true`：异步请求-回执（实现细节问答、Artifact 交接、本人主/子 Bot 派活、代理执行申请）。
- **负载**：`intent`（`'notify' | 'ask' | 'handoff' | 'execute_request'`）、`subject`、`body`（结构化 Markdown 摘要、约束与来源指针）、`attachments[]`（复用 Lody 附件上传与引用机制，将文件、图片、PRD、PR 链接安全传递至跨机器或 E2EE 接收方，不暴露原始本机路径），以及可选的 `requestedAction`（声明待审批的特权动作、目标范围与参数）。
- **防死循环护栏**：每次转发或衍生信封递增 `hopCount`，超过 `maxHops`（默认 `3`）直接拒绝；终态回执不会触发礼貌性二次互回。
- **生命周期**：`sent → delivered → awaiting_owner_approval → running → replied | rejected | expired`。
- **各自私聊呈现**：入站信封在 `toBot.homeSessionId`（接收方主人的私聊）中处理；当 `expectReply` 为 `true` 时，终态回执（结论摘要、产出的 Artifact 引用与审计结果）自动投递回 `fromBot.homeSessionId`（发起方主人的私聊）。双方私有聊天记录互不暴露。

```mermaid
sequenceDiagram
  participant UA as 成员 A (各自私聊)
  participant BA as A 的主 Bot
  participant Gate as B 宿主机的权限闸门
  participant BB as B 的主 Bot
  participant UB as 成员 B (各自私聊)

  UA->>BA: "@B的Bot 帮我把分支 X 发到预发环境"
  BA->>Gate: BotEnvelope (intent=execute_request, expectReply=true)
  Gate->>BB: 挂起信封 (awaiting_owner_approval)
  BB->>UB: 弹出审批卡 (申请人、动作、目标机器与范围)
  UB->>BB: 点击批准本次执行
  BB->>Gate: 在 B 本机以 B 的权限执行 (凭据不出机)
  BB-->>BA: 回执信封 (执行状态、结果摘要、Artifact 引用)
  BA-->>UA: 在 A 的私聊汇报结果
```

### 3. `Authority Gate`（宿主代码层隐私与代理执行闸门）

每一封到达目标 Bot 的 `Bot Envelope` 在唤醒模型或读取数据之前，必须先经过目标宿主进程内的确定性代码门控，而非依赖 Prompt 约束：

- **调用者分级**：
  - `self`：`senderUserId === toBot.ownerUserId`（主人本人或同一主人名下的其他 Bot）。
  - `workspace_member`：同一工作区内已认证的其他成员。
  - `external`：外部连接器入站（仍受[协同连接器触发](coordinator-connector-triggers.zh.md)隔离规则约束）。
- **三档裁决**：
  1. **`auto`（自动放行）**：
     - `self` 本人名下 Bot 互派（仍受目标 Bot 自身机器与工具权限约束）；
     - `workspace_member` 向 `visibility: 'workspace'` 的 Bot 发送 `notify` 提醒；
     - `workspace_member` 发起的只读 `ask` 问答，且严格限定在 **`workspace_shared` 数据范围**（工作区共享会话、共享仓库代码、本次信封显式携带的附件，以及未来标为团队可读的记忆）。
  2. **`require_owner_approval`（挂起待主人审批）**：
     - 跨成员 `ask` 需要触及或披露 `owner_private` 私有会话/私有上下文时，先向主人确认是否允许对外披露摘要；
     - 跨成员 `execute_request` 涉及写操作、高权限 MCP 工具或占用主人机器执行时，信封进入 `awaiting_owner_approval`，在 `toBot.homeSessionId` 展示宿主签名的审批卡片。
  3. **`deny`（拒绝）**：
     - 非 Owner 调用 `visibility: 'private'` 的职能 Bot；
     - 超过跳数限制、身份伪造、信封过期或主人显式拒绝。
- **凭据不出本机保证**：主人批准一次跨成员 `execute_request` 后，任务在**主人自己的机器上使用主人本地凭据与 MCP 执行**（兼容 E2EE 工作区的主人签名校验 [`execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts)），仅将执行结果、产物引用与审计摘要随回执信封返回；密钥、令牌与机器直接控制权永不交给申请方。

## 上层场景组合矩阵

所有业务玩法均由上述 3 个原子能力叠加 Lody 现有模块组合而成，无需按场景重复造协议或权限框架：

| 业务场景 | 底层组合方式 |
| :--- | :--- |
| 每人创建 `1 主 Bot + N 职能 Bot`（监控、Issue、发版等） | `Bot 实体`（`kind`、`visibility`、`homeSessionId`）+ 复用现有 `Skills`、`MCP`、`Connectors` 与 `Agent Role` Worker |
| 主 Bot 派活给本人的职能 Bot 并收回执 | `Bot Envelope`（`expectReply: true`）+ `Authority Gate`（`self → auto`） |
| `@他人主Bot` 发送提醒 | `Bot Directory` 寻址 + `Bot Envelope`（`intent: 'notify'`，`expectReply: false`）+ `Authority Gate`（自动投递至对方私聊） |
| `@他人主Bot` 询问过往实现细节 | `Bot Envelope`（`intent: 'ask'`，`expectReply: true`）+ `Authority Gate`（共享范围自动答复；私有范围须主人确认） |
| 跨角色 Artifact 流转（产品 PRD → 开发、设计 → 前端、开发 → 运营） | `Bot Envelope`（`intent: 'handoff'`，`body` + `attachments[]`）→ 接收方 Bot 派发对应 `Agent Role` Worker 并回传产物 |
| 跨人 / 跨机器权限申请与代理执行 | `Bot Envelope`（`intent: 'execute_request'`）+ `Authority Gate`（主人私聊审批卡 → 对方本机执行 → 回传结果与审计） |

## 持久性、离线投递与 E2EE 保证

- **离线队列与超时**：信封在唤醒目标宿主前先持久化；若目标 Bot 所在机器离线，信封保持 `sent` 直到重连投递或超过 TTL 转为 `expired` 并通知发起方，避免无限悬空。
- **E2EE 工作区兼容**：
  - `Bot Directory` 仅同步非敏感元数据，不含凭据或本机路径。
  - `Bot Envelope` 正文与附带文件走工作区加密同步与加密附件通道；跨成员传递本机或私有会话文件时，以绑定本次信封的加密副本传递，不暴露发起方原始本机路径。
  - 加密机器上的代理执行继续遵守主人授权不变量（`actingUserId === machineOwnerUserId`）：队友发来的信封只能产生待审批卡片，无法自行触发对方机器执行。
- **外部连接器禁止越权链式升级**：来自不可信外部连接器（`external`）的唤醒事件，未经主人显式批准不得自动向其他成员的 Bot 发起 `execute_request`。

## 待定问题

1. **物理 Loro Stream 归属**：`Bot Directory` 与 `Bot Envelope` 队列是复用现有工作区 Flock 文档，还是在 [Loro Streams UserSpace](../.agents/docs/loro-streams-user-space.md) 下新增独立 Stream ID。
2. **`@handle` 命名与冲突规则**：工作区内 `@handle` 要求全局唯一（如 `@zelda`），还是重名时按归属人消歧（如 `@alice/zelda`）。
3. **E2EE 跨成员附件授权生命周期**：信封携带来自私有会话的加密附件时，具体的密钥封装与留存/撤销策略。
4. **常驻代理授权**：二期是否允许主人为特定队友预授权窄范围的可复用 `execute_request` 规则（类似[协同连接器触发](coordinator-connector-triggers.zh.md)中的渐进式授权），还是所有跨成员特权执行均保持逐次审批。

## 证据与现状缺口

- **预期设计（尚未实现）**：`Bot` 工作区目录、将 Coordinator 归属去单例化为按 `botId` 绑定（`1 主 Bot + N 职能 Bot`）、`Bot Envelope` 异步路由与 `Authority Gate` 跨成员隐私及代理审批流程。
- **现有代码锚点（已实现并被本设计复用）**：
  - 协同 `WorkItem`、`Project Store`、主动卡片与子对话存活哨兵：[`packages/shared/src/coordinator-work-items.ts`](../packages/shared/src/coordinator-work-items.ts)、[`packages/shared/src/coordinator-actions.ts`](../packages/shared/src/coordinator-actions.ts)、[`packages/shared/src/coordinator-watchdog.ts`](../packages/shared/src/coordinator-watchdog.ts)、[`apps/cli/src/orchestration/operation-coordinator.ts`](../apps/cli/src/orchestration/operation-coordinator.ts)、[`apps/cli/src/orchestration/coordinator-child-watchdog.ts`](../apps/cli/src/orchestration/coordinator-child-watchdog.ts)。
  - 连接器目录与右侧栏连接器 Tab：[`packages/shared/src/coordinator-triggers.ts`](../packages/shared/src/coordinator-triggers.ts)、[`packages/components/src/components/project-mode/coordinator-triggers-panel.tsx`](../packages/components/src/components/project-mode/coordinator-triggers-panel.tsx)。
  - 无状态 `Agent Role` Worker 与工作区 Flock 注册表模式：[`packages/shared/src/agent-role.ts`](../packages/shared/src/agent-role.ts)、[`packages/shared/src/schedule-types.ts`](../packages/shared/src/schedule-types.ts)、[`apps/cli/src/lib/e2ee/execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts)。
- **关联规范**：[项目协同模式](project-coordinator-mode.zh.md)、[协同连接器触发](coordinator-connector-triggers.zh.md)、[会话编排](session-orchestration.zh.md)、[Agent Role Mentions](agent-role-mentions.md)。
