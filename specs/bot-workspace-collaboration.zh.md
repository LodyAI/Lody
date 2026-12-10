# Workspace 多 Bot 协作规范

Status: draft
Translation: current

[English](bot-workspace-collaboration.md)

## 场景

目前每个工作区成员最多拥有 1 条活跃的独立主 Bot 会话（见 [`project-board-model.ts`](../packages/components/src/components/project-mode/project-board-model.ts) 中的 `findWorkspaceBotSession`）。在多人团队中，需要补齐两类能力，同时避免按场景堆砌重复机制：

1. **每人多 Bot（`1 主 Bot + N 职能 Bot`）**：每名成员拥有 1 个自己命名的**主 Bot**（私人助手），以及任意多个专职**职能 Bot**（如 Issue 巡检、舆情监控、发版任务），各自隔离上下文并独立配置连接器、Skills 与 MCP 默认项。主 Bot 可向本人的职能 Bot 派发任务；主人也可将某个职能 Bot 公开到工作区目录，允许队友直接 `@mention`。
2. **各自私聊内的跨成员协作**：队友可以直接 `@mention` 他人的主 Bot（或公开职能 Bot）发送提醒、询问过往共享工作的实现细节、将跨角色制品（PRD、设计稿、PR）连同完整源对话上下文一起交接给对方，或向拥有敏感机器权限的成员发起代理执行申请；且各方全程只在**各自与自己主 Bot 的私聊**中交互，不强建共享群聊。

## 范围与既有契约边界

- **`Agent Role` 保留为无状态纯 Worker 角色**：[Agent Role](agent-role-mentions.md) 定义可复用的执行预设（目标机器、模型/运行参数与提示词）。人类与各类 Bot 均通过 `Agent Role` 派发具体干活的子对话；Bot 不替代也不与 `Agent Role` 合并。
- **本人内部 `主 Bot ↔ 职能 Bot` 直接复用现有编排机制**：同一主人名下的 Bot 互派不涉及授权主体切换，直接复用[会话编排](session-orchestration.zh.md)（`lody_session_chat`、`Operation`、`Session Inbox`、16 跳 `chainDepth`、`REVERSE_CHAT_FORBIDDEN`），不另造并行通信协议。
- **本规范明确不包含的范围**：
  - **Bot 持久化记忆系统**：将通过 Drive9 的 Markdown 文件能力单独构建，不在本规范中建模。
  - **主动式遗忘分支 / 空闲停滞唤醒**：待多 Bot 目录与跨成员收件箱落地后再叠加。

## 架构：两个新原语 + 复用四套既有机制

真正新增的底层原语收敛为 **2 个**：仅用于发现的 **Bot 目录**，以及仅用于跨成员换主体投递的 **跨成员 Bot 收件箱**。其余能力全部复用既有规范：

| 所需能力 | 归属 / 复用的既有机制 |
| :--- | :--- |
| Bot 发现、身份与 `@mention` 寻址 | **新增**：工作区 **Bot 目录**（仅用于展示与发现，不作为授权依据） |
| 跨成员换主体投递与离线排队 | **新增**：按接收用户的 **跨成员 Bot 收件箱**（仅追加回执、不可改写的原始主体来源） |
| 本人内部 `主 Bot ↔ 职能 Bot` 派活与防环预算 | 复用[会话编排](session-orchestration.zh.md)（`Operation` / `Session Inbox` / 16 跳 `chainDepth`） |
| 不可信入站内容的隔离只读执行 | 复用[协同连接器触发](coordinator-connector-triggers.zh.md) §5 的隔离基线与逐轮租约 |
| 数据可读范围与全文 Context 传递 | 复用[单会话访问控制](session-access.zh.md)的有效访问定义与个人只读授权 |
| 主人审批、原子消费与常驻窄授权 | 复用[协同连接器触发](coordinator-connector-triggers.zh.md) §5 的 `Proposal` 与渐进式授权 |

```mermaid
flowchart LR
  subgraph New["两个新增原语"]
    Dir["1. Bot 目录\n(工作区 Flock 行族)\n仅做发现与展示"]
    Inbox["2. 跨成员 Bot 收件箱\n{workspaceId}:bot-inbox:{recipientUserId}\n按接收方密封队列 + 仅追加回执"]
  end

  subgraph Host["接收方宿主运行时 (权威执行侧)"]
    Policy[("主人本地策略存储\nSQLite (普通) / 签名 v3 (E2EE)")]
    Lanes["按动作分三道准入\n1. 仅投递给人 (不唤醒模型)\n2. 隔离只读临时会话\n3. 主人审批 / 常驻窄授权"]
  end

  subgraph Existing["复用的 Lody 现有底座"]
    Orch["Operation / Session Inbox\n(本人内部派活 & 16 跳链预算)"]
    Access["session-access\n(有效读范围 & 交接只读授权)"]
    Iso["触发器隔离基线\n与原子 Proposal / 授权"]
    Worker["Agent Role (Worker)\nSkills · MCP · Connectors"]
  end

  Dir -->|"解析 botId"| Inbox
  Inbox -->|"同步至接收方各端与宿主"| Lanes
  Policy --> Lanes
  Lanes -->|"第 2 道"| Iso
  Lanes -->|"第 2 道 & 交接"| Access
  Lanes -->|"第 3 道"| Iso
  Lanes -->|"批准后的 Worker 执行"| Worker
  Orch -. "本人内部派活" .-> Worker
```

### 1. `Bot 目录`（仅用于发现与展示）

Bot 目录是工作区 Flock 中的一个新行族（与 `agentRole` 同模式，不存任何凭据或本机路径），**严格只做发现与展示**：

- **主 Bot 的确定性 `botId`**：成员主 Bot 的 `botId` 由 `(workspaceId, ownerUserId)` 确定性派生（类比 Schedule 的 `own_session`），避免 CRDT 离线并发创建出两个主 Bot；职能 Bot 使用生成的 UUID。
- **`@mention` 不可变绑定**：`@mention` 令牌必须绑定 `botId`，绝不靠 `handle` 解析。`handle` 不要求工作区全局唯一（离线并发无法保证），选择器按主人消歧显示，改名不会劫持投递。
- **字段**：`botId`、`ownerUserId`、`kind`（`'primary' | 'specialist'`）、`name`、`handle`、`avatar`、`visibility`（`'private' | 'workspace'`）、`homeSessionId`、`defaultMachineId`、`agentConfigId`、`skillIds[]`、`mcpServerIds[]`、`defaultWorkerRoleIds[]`。
- **目录非权威原则**：由于工作区 Flock 行可被成员修改，**接收方宿主绝不把目录里的 `ownerUserId`、`visibility` 或策略字段当成授权依据**。权威的公开开关、归属核验与常驻授权均保存在主人宿主本地 SQLite（普通工作区）及主人签名策略（E2EE 工作区，同[单会话访问控制](session-access.zh.md) v3 策略），并结合认证主体与机器归属核对。
- **按 `botId` 归属与多 Bot 边界**：
  - `WorkItem`、连接器绑定与 Bot 配置逻辑上归属 `botId`（不死绑单一 `homeSessionId`），避免对话过长更换 `homeSessionId` 时状态滞留在旧会话。
  - **多 Bot 项目/PR 去重**：同一成员拥有多个 Bot 时，某个项目或 PR 的变化只唤醒明确拥有该 `WorkItem` 或显式订阅了对应连接器规则的 Bot，禁止向名下所有 Bot 重复广播唤醒。
  - **MCP 默认优先级**：Bot 级 `mcpServerIds` 插入现有解析链，顺序为：`单轮显式选择 > Bot 默认 > 项目 > 机器 > 工作区`。

### 2. `跨成员 Bot 收件箱`（换主体的持久投递）

只有**跨成员**交互走跨成员 Bot 收件箱；本人内部 `主 Bot ↔ 职能 Bot` 直接走现有 `Operation` / `Session Inbox`。

- **按接收用户的私有 Stream（绝不进全员可读文档）**：每名成员拥有独立收件箱 `{workspaceId}:bot-inbox:{recipientUserId}`，严格遵守 [Loro Streams UserSpace](../.agents/docs/loro-streams-user-space.md) 的 `{workspaceId}:` 前缀契约。在 E2EE 工作区中，条目密封给接收方设备（沿用现有派发帧密封方式），保证双方私聊内容不泄露到全员共享文档。
- **离线可见与并发隔离**：
  - 收件箱按接收用户同步至手机与桌面各端，因此提醒、交接卡片与待审批请求**在接收方宿主机器离线时也能立刻看到**。
  - 宿主机器上线后再认领需要模型或执行处理的条目，并为每条入站请求开启**一次性隔离处理会话**——绝不与主人自己在 `toBot.homeSessionId` 里的私聊抢串行队列，也绝不把外来文本混入主人私聊上下文。`toBot.homeSessionId` 仅展示简洁的摘要或审批卡片。
- **仅追加回执（避免跨宿主单一可变状态枚举）**：
  - 发送方写入一条以 `envelopeId` 为幂等键的不可变 `BotInboxRequest`（至少一次投递 + 按 `envelopeId` 去重）。
  - 接收方宿主或客户端各自追加独立回执（`claimed`、`approval_decided`、`completed`、`rejected`、`expired`），界面状态由回执确定性推导。
  - **超时（`expired`）语义**：仅适用于待审批的执行或私有披露提案（提醒与交接不过期），且不向 E2EE 执行意图校验（[`execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts)）引入挂钟时间裁决。
- **不可改写的原始主体与最低可信度传播**：
  - 每条跨成员请求携带经认证的 `originPrincipalUserId`、`originTrustTier`（`'workspace_member' | 'external_connector'`）、`originBotId`、`targetBotId`、`correlationId`，并直接并入[会话编排](session-orchestration.zh.md)的 16 跳 `chainDepth` 预算（不另设平行 `hopCount`）。
  - 由该请求触发的任意后续转发或内部 `主 Bot ↔ 职能 Bot` 派发，**必须全程保留 `originPrincipalUserId` 并沿链取最低可信度 `min(currentTrustTier, parentTrustTier)`**，杜绝跨成员或外部连接器请求经二次转发洗白成 `self`。
- **完整上下文与制品传递**：
  - `body` 承载简洁 Markdown 说明；`intent`（`'notify' | 'ask' | 'handoff' | 'execute_request'`）**仅作展示提示，不参与授权判定**。
  - **完整对话 Context（`sessionRefs[]`）**：交接工作时（如产品把 PRD 讨论交给开发 Bot），发送方可附带源 `sessionRefs[]` 并同时签发[单会话访问控制](session-access.zh.md)的个人只读授权（`{sessionId, userId: recipientUserId, level: 'read'}`），接收方及其 Bot 即可直接阅读全文并在自己会话中引用，无需复制冗长历史。
  - **附件（`attachments[]`）**：跨成员文件与图片按**交付即快照副本**传递。在 E2EE 工作区中，密封清单携带单文件解密密钥，送达后不可撤回，留存跟随接收方会话，中继仅签发附件范围的下载授权。

### 3. 按接收端动作分三道的宿主准入与主体交接

接收方宿主运行时严格按 **（a）`originPrincipalUserId` 与 `originTrustTier`** 以及 **（b）接收端将要执行的实际动作** 裁决，绝不信任发送方自报的 `intent`：

```mermaid
sequenceDiagram
  participant UA as 成员 A (私聊)
  participant BA as A 的主 Bot
  participant Inbox as B 的私有收件箱
  participant HostB as B 的宿主机
  participant UB as 成员 B (任意端)

  UA->>BA: "@B的Bot 在机器 M 上发布分支 X"
  BA->>Inbox: 不可变 BotInboxRequest (origin=A, envelopeId, 冻结摘要)
  Inbox-->>UB: 立刻展示审批卡 (B 宿主机离线也可见)
  UB->>HostB: 原子批准 (proposalId, inputDigest, 机器 M, Role R)
  HostB->>HostB: 执行主体由 A 交接为 B; 在机器 M 启动 Worker
  HostB-->>UB: 默认由主人查看输出后再决定回传
  HostB->>Inbox: 追加 completed 回执并将结果写入 A 的收件箱
  Inbox-->>UA: 在 A 的私聊呈现结果摘要与产物引用
```

1. **第 1 道 — 仅投递给人（不唤醒模型）**：
   - 提醒（`notify`）与交接通知（`handoff`）直接落成接收方收件箱与私聊中的摘要/确认卡片，不唤醒任何模型、不自动拉起 Worker。收到 `handoff` 卡片后，由接收方本人决定是否开工及选用哪个 Worker Role。
2. **第 2 道 — 隔离只读回答**：
   - 仅用于不涉及主人本地 MCP 凭据、无写/终端工具、不加载 `homeSession` 历史的只读问答。
   - 在一次性隔离会话中运行，直接复用[协同连接器触发](coordinator-connector-triggers.zh.md) §5 的隔离基线与逐轮 `TriggerTurnLease`。
   - 可读取的会话与资源严格等于 `originPrincipalUserId` 按[单会话访问控制](session-access.zh.md)本就拥有的有效读权限。
   - **含主人本地 MCP 凭据的公开职能 Bot**：队友调用依赖主人本地 MCP 凭据或宿主环境的公开职能 Bot，本质上属于代理执行（走**第 3 道**），不能算第 2 道自动放行。
3. **第 3 道 — 主人决策或常驻窄授权（其余一律走此道）**：
   - **私有上下文披露**：若回答问题需要超出 `originPrincipalUserId` 有效读范围的私有信息，接收方 Bot 先生成**回复草稿**，由主人审阅草稿内容后再点发送，而非批准抽象的“允许披露”。
   - **代理 / 特权执行（支持指定主人名下目标机器）**：
     - **与[消息作者身份](message-author-identity.zh.md)的显式衔接**：同主体内部派发始终保持原始人类为授权主体；跨成员代理执行明确在**主人原子批准交易（或命中常驻窄授权）的那一步**，将**执行主体**由 `originPrincipalUserId`（成员 A）交接为 `approvingOwnerUserId`（成员 B），同时在不可变来源与审计记录中保留 A 作为 `originPrincipalUserId`。
     - **冻结输入绑定**：主人批准的不是任由模型自由发挥的自然语言，而是冻结的 `BotExecutionProposal`（绑定 `proposalId`、`envelopeId`、`inputDigest`、B 名下的 `targetMachineId`、`agentRoleId`、`workerModeCap`、`configRevision`、`grantRevision`——支持显式指定主人名下有权限的目标机器，突破触发器 v1 的同机限制）。审批在单次 SQLite `IMMEDIATE` 事务中原子消费 `proposalId`（复用[协同连接器触发](coordinator-connector-triggers.zh.md) §5 的 `TriggerActionProposal` 模式）。E2EE 下将 `inputDigest` 写入 `turnExecutionContent` / 权限签名；普通工作区记入宿主收据。运行期工具调用仍遵守 B 的正常权限模式。
     - **常驻窄授权（一期建模）**：为使“公开的发版 Bot 给全队使用”真正可用，一期即支持主人创建带版本号的窄范围常驻授权，保存在主人宿主本地 SQLite（E2EE 下由主人签名），按 `(botId, requesterScope: userId | 'workspace', actionTemplate, targetMachineId, agentRoleId, workerModeCap, configRevision, grantRevision)` 索引，复用触发器规范的渐进式原子升级模式。不可信的 `external_connector` 来源永不命中跨成员常驻执行授权。
     - **诚实的外泄边界表述**：在 B 的机器上执行保证**不向 A 交出凭据通道、密钥和机器直接访问权**；但 A 的输入若含提示注入，仍可能诱导执行模型把敏感信息打印到返回文本中。因此第 3 道执行结果默认支持**回传前由主人审阅确认**，仅在主人对窄常驻授权显式开启自动回传时直接返回。

## 上层场景组合矩阵

| 业务场景 | 底层组合方式 |
| :--- | :--- |
| 每人创建 `1 主 Bot + N 职能 Bot`（监控、Issue、发版等） | `Bot 目录`（确定性主 `botId`、UUID 职能 Bot）+ 按 `botId` 归属的 `WorkItem` / `Connectors` / `Skills` / `MCP` + `Agent Role` Worker |
| 本人内部 `主 Bot ↔ 职能 Bot` 派活与汇报 | 复用[会话编排](session-orchestration.zh.md)（`lody_session_chat` / `Operation` / `Session Inbox`，不走跨成员收件箱） |
| `@他人主Bot` 发送提醒 | `Bot 目录`（`botId`）→ `跨成员收件箱` → **第 1 道**（仅投递给人，离线可见，不唤醒模型） |
| `@他人主Bot` 询问过往实现细节 | `跨成员收件箱` → **第 2 道**（按 `session-access` 限定的隔离只读会话）；触及私有内容则转 **第 3 道**（主人审阅回复草稿） |
| 跨角色制品与完整上下文交接（产品 PRD → 开发、设计 → 前端、开发 → 运营） | `跨成员收件箱`（`body` + `attachments[]` 快照 + `sessionRefs[]` 配 `session-access` 只读授权）→ **第 1 道**交接卡片，由接收方决定是否开工 |
| 跨人 / 跨机器特权代理执行（含带本地 MCP 凭据的公开职能 Bot） | `跨成员收件箱` → **第 3 道**（冻结 `BotExecutionProposal` 原子审批或常驻窄授权 → 主人目标机器执行 → 默认主人审阅后回传） |

## 待定问题

1. **普通工作区的发送者认证**：E2EE 工作区通过设备签名与成员账本密码学验证 `originPrincipalUserId`；普通工作区需明确 `{workspaceId}:bot-inbox:{recipientUserId}` 写入路径的服务端认证机制，防止恶意客户端伪造发送者。
2. **跨设备主人审批路由**：成员 B 在手机或笔记本上批准指向其台式机/构建机 M 的执行提案时，明确签名提案送达机器 M 的具体通道（扩展远程 `session-control` / E2EE 主人签名意图）。
3. **`homeSessionId` 压缩与轮换**：决定 `homeSessionId` 是永久不变配合自动上下文压缩，还是支持显式轮换新会话并保持 `botId` 名下 `WorkItem` 与连接器不断联。

## 证据与现状缺口

- **预期架构（尚未实现）**：`Bot 目录` Flock 行族、按 `botId` 归属的多 Bot（`1 主 Bot + N 职能 Bot`）、按接收用户的 `{workspaceId}:bot-inbox:{recipientUserId}` 私有收件箱与仅追加回执、不可改写 `originPrincipalUserId` 与最低可信度传播，以及三道准入、冻结 `BotExecutionProposal` 与常驻窄授权。
- **现有代码锚点（已实现并被本设计复用）**：
  - 成员级 Bot 查找、`WorkItem`、主动卡片与子对话存活哨兵：[`packages/components/src/components/project-mode/project-board-model.ts`](../packages/components/src/components/project-mode/project-board-model.ts)（`findWorkspaceBotSession`）、[`packages/shared/src/coordinator-work-items.ts`](../packages/shared/src/coordinator-work-items.ts)、[`packages/shared/src/coordinator-actions.ts`](../packages/shared/src/coordinator-actions.ts)、[`packages/shared/src/coordinator-watchdog.ts`](../packages/shared/src/coordinator-watchdog.ts)、[`apps/cli/src/orchestration/coordinator-child-watchdog.ts`](../apps/cli/src/orchestration/coordinator-child-watchdog.ts)。
  - 连接器目录、右侧栏 Tab、触发器隔离基线与原子提案模式：[`packages/shared/src/coordinator-triggers.ts`](../packages/shared/src/coordinator-triggers.ts)、[`packages/components/src/components/project-mode/coordinator-triggers-panel.tsx`](../packages/components/src/components/project-mode/coordinator-triggers-panel.tsx)、[`apps/cli/src/automations/connectors/service.ts`](../apps/cli/src/automations/connectors/service.ts)。
  - `Agent Role` Worker、`session-access`、作者身份与 E2EE 意图校验：[`packages/shared/src/agent-role.ts`](../packages/shared/src/agent-role.ts)、[`packages/platform/src/session-access.ts`](../packages/platform/src/session-access.ts)、[`apps/cli/src/orchestration/operation-coordinator.ts`](../apps/cli/src/orchestration/operation-coordinator.ts)、[`apps/cli/src/lib/e2ee/execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts)。
- **关联规范**：[项目协同模式](project-coordinator-mode.zh.md)、[协同连接器触发](coordinator-connector-triggers.zh.md)、[会话编排](session-orchestration.zh.md)、[单会话访问控制](session-access.zh.md)、[消息作者身份](message-author-identity.zh.md)、[Agent Role Mentions](agent-role-mentions.md)。
