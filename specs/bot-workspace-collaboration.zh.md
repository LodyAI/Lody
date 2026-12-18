# Workspace 多 Bot 协作规范

Status: draft
Translation: current

[English](bot-workspace-collaboration.md)

## 场景

目前每个工作区成员最多拥有 1 条活跃的独立主 Bot 会话（见 [`project-board-model.ts`](../packages/components/src/components/project-mode/project-board-model.ts) 中的 `findWorkspaceBotSession`）。在多人团队中，需要补齐两类能力，同时避免按功能堆砌重复机制：

1. **每人多 Bot（`1 主 Bot + N 职能 Bot`）**：每名成员拥有 1 个自己命名的**主 Bot**（私人助手），以及任意多个专职**职能 Bot**（如 Issue 巡检、舆情监控、发版任务），各自隔离上下文并独立配置连接器、Skills 与 MCP 默认项。主 Bot 可向本人的职能 Bot 派发任务；主人也可将某个职能 Bot 公开到工作区目录，允许队友直接 `@mention`。
2. **各自私聊内的跨成员协作**：队友可以直接 `@mention` 他人的主 Bot（或公开职能 Bot）发送提醒、询问过往共享工作的实现细节、将跨角色制品（PRD、设计稿、PR）连同完整源对话上下文一起交接给对方，或向拥有敏感机器权限的成员发起代理执行申请；各方全程只在**各自与自己主 Bot 的私聊**中交互，不强建共享群聊。

## 范围与既有契约边界

- **`Agent Role` 保留为无状态纯 Worker 角色**：[Agent Role](agent-role-mentions.md) 仅作为可复用的执行预设（目标机器、模型/运行参数与提示词）。人类与各类 Bot 均通过 `Agent Role` 派发具体干活的子对话；Bot 不替代也不与 `Agent Role` 合并。
- **本人内部 `主 Bot ↔ 职能 Bot` 直接复用现有编排机制**：同一主人名下的 Bot 互派不涉及授权主体切换，直接复用[会话编排](session-orchestration.zh.md)（`lody_session_chat`、`Operation`、`Session Inbox`、16 跳 `chainDepth`、`REVERSE_CHAT_FORBIDDEN`），不另造并行通道。
- **本规范明确不包含的范围**：
  - **Bot 持久化记忆系统**：将通过 Drive9 的 Markdown 文件能力单独构建，不在本规范中建模。
  - **主动式遗忘分支 / 空闲停滞唤醒**：待多 Bot 目录与跨成员收件箱落地后再叠加。

## 架构：两个新原语 + 复用四套既有机制

真正新增的底层原语收敛为 **2 个**：仅用于发现的 **Bot 目录**，以及仅用于跨成员换主体投递的 **跨成员 Bot 收件箱**。其余能力全部复用既有规范：

| 所需能力 | 归属 / 复用的既有机制 |
| :--- | :--- |
| Bot 发现、身份与 `@mention` 寻址 | **新增**：工作区 **Bot 目录**（仅用于展示与发现，不作为授权依据） |
| 跨成员换主体投递与离线排队 | **新增**：按接收用户的 **跨成员 Bot 收件箱**（单一认领者回执、不可改写原始主体） |
| 本人内部 `主 Bot ↔ 职能 Bot` 派活与防环预算 | 复用[会话编排](session-orchestration.zh.md)（`Operation` / `Session Inbox` / 16 跳 `chainDepth`） |
| 不可信入站内容的隔离只读执行 | 复用[协同连接器触发](coordinator-connector-triggers.zh.md) §5 的隔离基线与逐轮租约 |
| 数据可读范围与全文 Context 传递 | 复用[单会话访问控制](session-access.zh.md)的有效访问定义与个人只读授权 |
| 主人审批与渐进式授权 | 复用[协同连接器触发](coordinator-connector-triggers.zh.md) §5 的提案与渐进授权模型 |

```mermaid
flowchart LR
  subgraph New["两个新增原语"]
    Dir["1. Bot 目录\n(工作区 Flock 行族)\n仅做发现与展示"]
    Inbox["2. 跨成员 Bot 收件箱\n{workspaceId}:bot-inbox:{recipientUserId}\n按接收方队列 + 单一认领者回执"]
  end

  subgraph Host["接收方宿主运行时 (权威执行侧)"]
    Policy[("主人本地 / 主人签名策略")]
    Lanes["按动作分三道准入\n1. 仅投递给人 (不唤醒模型)\n2. 隔离只读临时会话\n3. 主人决策 / 常驻窄授权"]
  end

  subgraph Existing["复用的 Lody 现有底座"]
    Orch["Operation / Session Inbox\n(本人内部派活 & 16 跳链预算)"]
    Access["session-access\n(有效读范围 & 交接只读授权)"]
    Iso["触发器隔离基线\n与原子提案 / 授权"]
    Worker["Agent Role (Worker)\nSkills · MCP · Connectors"]
  end

  Dir -->|"绑定归属的 botId"| Inbox
  Inbox -->|"同步至接收方各端与认领宿主"| Lanes
  Policy --> Lanes
  Lanes -->|"第 2 道"| Iso
  Lanes -->|"第 2 道 & 交接"| Access
  Lanes -->|"第 3 道"| Iso
  Lanes -->|"批准后的 Worker 执行"| Worker
  Orch -. "本人内部派活" .-> Worker
```

### 1. `Bot 目录`（仅做发现与展示，ID 绑定归属）

Bot 目录是工作区 Flock 中的新行族（与 `agentRole` 同模式，不存任何凭据或本机路径），**严格只用于发现与展示**：

- **绑定归属的 `botId`（同时防止 CRDT 重复创建与路由劫持）**：
  - 成员主 Bot 的 `botId` 由 `(workspaceId, ownerUserId)` 确定性派生，既避免离线并发创建出两个主 Bot，也允许发送端重算校验归属。
  - 职能 Bot 的 `botId` 同样绑定主人身份（由主人身份与随机数派生，E2EE 下由主人签名该行），防止恶意成员篡改共享目录行的 `ownerUserId` 字段劫持交接与附件。
  - `@mention` 令牌绑定不可变的 `botId` 而非 `handle`。`handle` 不要求工作区全局唯一；选择器展示的主人姓名取自成员名册而非目录行，改名无法劫持投递。
- **目录非权威原则**：权威的公开性、归属核验与常驻授权保存在主人宿主本地策略存储（普通工作区）或主人签名策略（E2EE，同[单会话访问控制](session-access.zh.md) v3），绝不信任共享 Flock 行字段。
- **`homeSessionId` 纪元派生与按 `botId` 归属**：
  - `homeSessionId` 由 `(botId, epoch)` 确定性派生（类比 Schedule 的 `own_session`），避免多端离线各建一个 home 会话；对话过长需要轮换时递增 `epoch`。
  - `WorkItem`、连接器与 Bot 配置逻辑上归属 `botId`，轮换 `homeSessionId` 不丢失状态（实现前需同步修订[项目协同模式](project-coordinator-mode.zh.md)中 `WorkItem` 挂在单会话文档的存储约定）。
  - **多 Bot 项目/PR 去重**：同一成员拥有多个 Bot 时，项目或 PR 变化只唤醒明确拥有对应 `WorkItem` 或显式订阅连接器规则的 Bot。
  - **MCP 默认优先级**：`单轮显式选择 > Bot 默认 > 项目 > 机器 > 工作区`，但**项目级显式清空禁用（`[]`）必须被尊重**，Bot 默认不得静默重新打开。

### 2. `跨成员 Bot 收件箱`（换主体的持久投递）

只有**跨成员**交互走跨成员 Bot 收件箱；本人内部 `主 Bot ↔ 职能 Bot` 直接走现有 `Operation` / `Session Inbox`。

- **按接收用户的私有收件箱**：每名成员拥有 `{workspaceId}:bot-inbox:{recipientUserId}`，严格遵守 [Loro Streams UserSpace](../.agents/docs/loro-streams-user-space.md) 的 `{workspaceId}:` 前缀契约。私密跨成员往来不进入全员可读文档。
- **发送端外发闸门**：携带附件或 `sessionRefs` 的跨成员外发，以及在来源可信度低于主人本人输入的轮次（例如外部连接器唤醒）中发起的任何跨成员外发，均须**发起方本人显式确认**后才能发出。签发 `sessionRefs` 只读授权遵守[单会话访问控制](session-access.zh.md)（仅会话所在机器的主人可分享，E2EE 下须个人设备签名）。
- **离线可见、单一认领者与回执镜像**：
  - 收件箱同步至接收方各端，因此提醒、交接与待处理请求在接收方宿主离线时也能立刻看到。
  - 每条请求只有**唯一确定的认领宿主**（代理执行由目标机器 M 认领，其余由目标 Bot 的默认机器认领）。各端提交的批准、拒绝与过期均只是输入，由单一认领者按 `envelopeId` 原子裁定最先生效的一条并写入权威回执。
  - 关键回执（`claimed`、`completed`、`rejected`、`expired`）均镜像回写发送方收件箱，避免发送方悬空等待。超时（`expired`）仅适用于待审批的执行/披露请求（提醒与交接不过期），且只在认领者裁决事务内判断，不向 E2EE 执行意图校验（[`execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts)）引入挂钟时间判断。
  - 每条需模型或执行处理的请求在**一次性隔离处理会话**中运行，不占用 `toBot.homeSessionId` 串行队列、不污染主人私聊上下文；`toBot.homeSessionId` 仅呈现摘要或操作卡片。
- **不可改写原始主体与共享链预算**：
  - 请求携带经认证的 `originPrincipalUserId`、`originTrustTier`、`originBotId`、`targetBotId`、`correlationId`，并直接并入[会话编排](session-orchestration.zh.md)的 16 跳 `chainDepth` 预算（需同步修订[会话编排](session-orchestration.zh.md)与[消息作者身份](message-author-identity.zh.md)）。
  - 后续转发全程保留 `originPrincipalUserId` 并沿链取最低可信度。主人显式人工批准重置 `chainDepth`（同人类输入），常驻自动授权不重置。
- **上下文与制品传递**：
  - 发送方填写的 `intent`（`notify`、`ask`、`handoff`、`execute_request`）**仅作展示提示**，不参与授权。
  - **完整对话 Context**：`handoff` 可附带 `sessionRefs[]` 并由发送方同时签发[单会话访问控制](session-access.zh.md)个人只读授权，接收方及其 Bot 可直接读原文并引用。
  - **附件**：跨成员文件与图片按**交付即快照副本**传递（送达后不可撤回，留存跟随接收方会话）。

### 3. 按接收端实际动作分三道的宿主准入

接收方宿主严格按 **（a）`originPrincipalUserId` 与 `originTrustTier`** 以及 **（b）接收端实际要做的动作** 裁决：

```mermaid
sequenceDiagram
  participant UA as 成员 A (私聊)
  participant BA as A 的主 Bot
  participant InboxB as B 的私有收件箱
  participant UB as 成员 B (任意端)
  participant HostM as 目标机器 M (唯一认领者)

  UA->>BA: "@B的Bot 在机器 M 上发布分支 X"
  BA->>InboxB: 不可变请求 (origin=A, envelopeId, 冻结摘要)
  InboxB-->>UB: 立刻展示待处理请求卡 (M 离线也可见)
  UB->>InboxB: 客户端签名决定 (envelopeId, inputDigest, M, Role R, 权限上限)
  HostM->>HostM: 唯一认领者原子消费决定; 执行主体由 A 交接为 B
  HostM-->>UB: 执行结果默认由主人审阅后再回传
  HostM->>InboxB: 写入权威回执并镜像结果回 A 的收件箱
  InboxB-->>UA: 在 A 的私聊呈现结果摘要与产物引用
```

1. **第 1 道 — 仅投递给人（不唤醒模型）**：
   - 提醒与 `handoff` 交接直接落为收件箱/私聊卡片，不唤醒模型、不自动派发 Worker；收到交接卡片后由接收方自行决定是否开工及选用哪个 `Agent Role` Worker。
2. **第 2 道 — 隔离只读回答**：
   - 在一次性隔离会话中运行，复用[协同连接器触发](coordinator-connector-triggers.zh.md) §5 的隔离基线与逐轮租约，**完全禁用写文件、终端、宿主/MCP 凭据以及 `lody_session_create` / `lody_session_chat`**（从根上切断二次转发洗白路径）。
   - **严格可读范围**：限定为 **`originPrincipalUserId` 按[单会话访问控制](session-access.zh.md)的有效读权限 ∩ 宿主自身可读范围**。一期第 2 道**不读取宿主本机文件系统**（防止泄露未提交代码或 `.env`），也不加载未来接入的 Drive9 记忆。
   - 凡依赖主人本地 MCP 凭据或宿主环境的公开职能 Bot，一律走**第 3 道**，不走第 2 道自动放行。
3. **第 3 道 — 主人决策或常驻窄授权**：
   - **两步式私有回复起草**：第 2 道在可读范围内答不了时，先给主人展示确认卡片（是否基于私有内容起草）；主人点击后再跑一次无写、无终端、无派发的起草运行，草稿仍须主人审阅后发出。
   - **代理 / 特权执行**：
     - **显式主体交接**：与[消息作者身份](message-author-identity.zh.md)的同主体规则相衔接——跨成员代理执行仅在目标机器 M 原子消费 B 的签名批准（或命中常驻窄授权）时，将**执行主体**由 `originPrincipalUserId`（成员 A）交接为 `approvingOwnerUserId`（成员 B），并在来源与审计记录中保留 A。在 B 机器上产生的代码提交署名遵循[Git 提交身份](git-commit-identity.zh.md)中“请求者不等于机器主人”的规则。
     - **冻结输入与主人选定执行参数**：B 的签名批准绑定 `(envelopeId, inputDigest, targetMachineId, agentRoleId, permissionCap)`——其中 `inputDigest` 摘要 Worker 实际收到的完整冻结输入块（A 原文加来源标注，或经 B 编辑后的版本），`agentRoleId` 与权限上限由 B 审批时选定。运行期工具调用继续遵守 B 的正常权限模式。
     - **诚实的外泄边界**：在 B 机器上执行保证不向 A 交出凭据通道、密钥与机器访问权；但 A 的输入若含提示注入，仍可能诱导模型把敏感内容打印到输出文本中，因此第 3 道执行结果默认**回传前由主人审阅确认**（仅常驻窄授权显式勾选时允许自动回传）。

## 上层场景组合矩阵

| 业务场景 | 底层组合方式 |
| :--- | :--- |
| 每人创建 `1 主 Bot + N 职能 Bot` | `Bot 目录`（绑定归属 `botId`、`(botId, epoch)` home 会话）+ 按 `botId` 归属的 `WorkItem` / `Connectors` / `Skills` / `MCP` + `Agent Role` Worker |
| 本人内部 `主 Bot ↔ 职能 Bot` 派活与汇报 | 复用[会话编排](session-orchestration.zh.md)（`lody_session_chat` / `Operation` / `Session Inbox`） |
| `@他人主Bot` 发送提醒 | `Bot 目录`（`botId`）→ `跨成员收件箱` → **第 1 道**（仅投递给人，离线可见，不唤醒模型） |
| `@他人主Bot` 询问共享工作细节 | `跨成员收件箱` → **第 2 道**（隔离只读、按 `session-access` 交集、不读本机文件）；涉私有内容则走 **第 3 道**两步起草审阅 |
| 跨角色制品与完整上下文交接（产品→开发、设计→前端、开发→运营） | 发送方确认 → `跨成员收件箱`（`body` + 附件快照 + `sessionRefs[]` 配 `session-access` 只读授权）→ **第 1 道**交接卡片 |
| 跨人 / 跨机器特权代理执行 | `跨成员收件箱` → **第 3 道**（客户端签名决定由目标机器 M 唯一消费 → Worker 执行 → 默认主人审阅后回传） |

## 待完善的安全与权限 TODO（实现前细化）

以下较复杂的权限、传输与密码学边界暂记入 TODO，待主干方案稳定后单独细化；这里先记录评审收敛的建议方向：

- [ ] **TODO 1 — 按接收方收件箱的读写分离传输、发送者认证、限额与 E2EE 密钥层**：
  - *问题*：`{workspaceId}:bot-inbox:{recipientUserId}` 需要全员可写、仅接收者可读；现有 UserSpace 尚未定义按流区分读写的令牌范围；普通工作区不能轻信客户端自填的发送者字段；E2EE 若只密封给当前设备列表，新配对设备将无法读到历史收件箱。
  - *建议方向*：将服务端代写或只写令牌作为一期前置条件；E2EE 明确密封到接收方个人内容/身份密钥层（或如实界定新设备可见范围）；补充按发送者的条数、体积、留存清理与第 2 道模型额度上限。
- [ ] **TODO 2 — 常驻窄授权（`actionTemplate` 与动态成员范围）**：
  - *问题*：自由文本匹配模板会退化为让模型充当闸门；`requesterScope: 'workspace'` 需明确是否自动覆盖后续加入的新成员。
  - *建议方向*：采用带类型参数的结构化骨架，按 `(botId, requesterScope, targetMachineId, agentRoleId, permissionCap, configRevision, grantRevision)` 存主人本地/主人签名策略，复用[协同连接器触发](coordinator-connector-triggers.zh.md) §5 渐进式授权，自动回传须显式勾选，且 `external_connector` 来源永不命中。
- [ ] **TODO 3 — E2EE 跨成员加密附件快照的密钥生命周期**：
  - *问题*：明确密封清单内单文件密钥封装格式、中继仅附件范围的下载授权，以及从私有会话发出的文件快照留存与清理策略。
- [ ] **TODO 4 — 含主人本地 MCP 凭据的公开职能 Bot 细化策略**：
  - *问题*：细化团队公开职能 Bot（如公开的发版 Bot）结合第 3 道审批、结构化常驻模板、主人本地 MCP 执行与回传防外泄检查的交互与边界。
- [ ] **TODO 5 — 关联规范的同步修订**：
  - 实现前同步修订[项目协同模式](project-coordinator-mode.zh.md)（`WorkItem` 改挂 `botId` 及 `(botId, epoch)` 轮换后的存放位置）、[会话编排](session-orchestration.zh.md)（链上透传 `originPrincipalUserId` 与最低可信度、人工批准重置 `chainDepth`）以及[消息作者身份](message-author-identity.zh.md)（主人批准处的执行主体显式交接）。

## 证据与现状缺口

- **预期架构（尚未实现）**：绑定归属的 `Bot 目录` 行族、`(botId, epoch)` 多 Bot 状态归属、按接收方的 `{workspaceId}:bot-inbox:{recipientUserId}` 单一认领者收件箱、发送端外发确认及三道跨成员准入。
- **现有代码锚点（已实现并复用）**：
  - 成员级 Bot 查找、`WorkItem`、主动卡片与子对话存活哨兵：[`packages/components/src/components/project-mode/project-board-model.ts`](../packages/components/src/components/project-mode/project-board-model.ts)（`findWorkspaceBotSession`）、[`packages/shared/src/coordinator-work-items.ts`](../packages/shared/src/coordinator-work-items.ts)、[`packages/shared/src/coordinator-actions.ts`](../packages/shared/src/coordinator-actions.ts)、[`packages/shared/src/coordinator-watchdog.ts`](../packages/shared/src/coordinator-watchdog.ts)、[`apps/cli/src/orchestration/coordinator-child-watchdog.ts`](../apps/cli/src/orchestration/coordinator-child-watchdog.ts)。
  - 连接器目录、右侧栏 Tab、触发器隔离基线与提案模型：[`packages/shared/src/coordinator-triggers.ts`](../packages/shared/src/coordinator-triggers.ts)、[`packages/components/src/components/project-mode/coordinator-triggers-panel.tsx`](../packages/components/src/components/project-mode/coordinator-triggers-panel.tsx)、[`apps/cli/src/automations/connectors/service.ts`](../apps/cli/src/automations/connectors/service.ts)。
  - `Agent Role` Worker、`session-access`、作者身份与 E2EE 意图校验：[`packages/shared/src/agent-role.ts`](../packages/shared/src/agent-role.ts)、[`packages/platform/src/session-access.ts`](../packages/platform/src/session-access.ts)、[`apps/cli/src/orchestration/operation-coordinator.ts`](../apps/cli/src/orchestration/operation-coordinator.ts)、[`apps/cli/src/lib/e2ee/execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts)。
- **关联规范**：[项目协同模式](project-coordinator-mode.zh.md)、[协同连接器触发](coordinator-connector-triggers.zh.md)、[会话编排](session-orchestration.zh.md)、[单会话访问控制](session-access.zh.md)、[消息作者身份](message-author-identity.zh.md)、[Git 提交身份](git-commit-identity.zh.md)、[Agent Role Mentions](agent-role-mentions.md)。
