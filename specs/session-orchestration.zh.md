# 会话编排

Status: draft
Translation: current

[English](session-orchestration.md)

Agent 通过 Lody 委派异步工作时，每个委派目标都会从发起它的人类 Turn
继续同一条因果链。Lody 最多接受 16 次这样的跳转。已经处于深度 16 的
Turn 再发起命令时，会在创建 Operation 或目标 Session 之前被拒绝，并返回
不可重试的 `CHAIN_DEPTH_EXCEEDED` 错误。

这个深度统计自上一个人类 Turn 以来的链路式机器派发次数，既不是通用的
`parentSessionId` 树深度，也不属于任何一种传输介质。创建 Session、向另一个
Session 发送工作、以及投递自动化续航输入，都会让目标 Turn 增加一层，无论输入
由何种机制送达；自动化账本也不例外
（见[会话自动化事件](session-automation-events.zh.md)）。通过 Lody 投递
Operation 完成回执（自动续跑）不增加跳数：它保留当前输入与成员的最大深度，
因此 Agent 收到回执后继续与目标对话不会累积跳数，而链路式调用
（`A -> B -> C -> ...`）仍按每跳加一计数。人类 Turn 将计数归零，普通人类 Turn
缺少深度时从零开始。这个上限仍是共享协议中的固定值；修改它必须同步更新所有
生产者、恢复路径、可执行模型和本 Spec。

上限在到达之前和到达时都可见。从深度 8（软上限）开始，每个被接受的 create
或 chat 回复都带 `chainBudget`：委派 Turn 所在的跳数、上限和剩余跳数。它只陈述
事实，供发起派发的 Agent 安排后续工作。命令被拒绝时，调用方 Session 里会留下
一条提示，让人类知道委派已停止，发送新消息会开始新的链。

Operation 续跑可以在深度 16 运行：它能读取结果并汇报，但不能继续委派。深度已经
超过 16 的续跑不会提交；这些结果保留到下一条人类输入，Session 中显示一条提示，
说明有多少结果在等待。

实验性的 Review agent 自动化已移除，不再在 MCP 委派链之外运行。
参见 [Review agent 移除](../.agents/notes/implemented/simplification/2026-10-10-remove-review-agent.zh.md)。

## 回复当前任务的发信人

当 A 的 Agent 输入驱动 B 的当前 turn 时，B 不能再向 A 创建新的 chat。
单条和旧兼容 chat 在派发前返回不可重试的 `REVERSE_CHAT_FORBIDDEN`。
批量中指向 A 的项独立失败；全部指向 A 的批量在接受 Operation 前拒绝。
其他目标仍可使用；已经接受的重试继续保留固定身份。

限制依据当前准确输入的发信人，不依据会话父子关系或更早的历史。
后来由用户或另一个会话发起的输入替换这个范围。识别需要已知的 Agent
发信人来源；缺少来源的旧输入继续可读并保留原行为。本次不新增留言工具，
也不改变结果派发时机。

## Agent chat 发给正在工作的会话

编排 Agent 会向仍在工作的会话补充后续工作或纠正信息。`lody_session_chat`（单条或批量模式）默认使用
`deliveryMode: "queue"`，安全排在活跃 turn 之后而不打断当前工作。显式传入 `deliveryMode: "steer"`
时，只要目标 agent 接受 steer，无论在本机还是另一台 Machine 上运行，都会将输入 steer 进当前 turn，
不受用户排队或引导偏好影响，也不管当前 turn 由谁发起。目标 agent 无法确认 steer 时，输入排队成为它的
下一个普通 turn。被 steer 的输入有自己的回复，作为它自己的 Operation 结果。

steer 是交接正在进行的工作，而不是让它失败。被委派的输入，其运行中的 turn 交接给
steer 进来的输入后，经由该后继 turn 继续推进。它的 Operation 在工作完成时完成，
结果是后继 turn 的最终回复；不会仅因被 steer 而报告 `TARGET_FAILED`。

发送了输入的 chat 返回投递回执，说明实际发生了什么：`steered`、排在当前 turn
之后的 `queued`，或者发给空闲目标的 `dispatched`。steer 回退到排队时报告 `queued`。
回执只出现在响应中、从不持久化，因此旧版本读取方不受影响。结果不确定，或由先前的
尝试或重放决定时，不返回回执。

本机能证明未送达的 steer 与人类发送一样转为下一个普通 turn。送达不确定时绝不重放：
该项以不可重试的 `STEER_DELIVERY_UNKNOWN` 失败，由发起请求的 Agent 决定是否重发。
远端目标复用共享的历史函数确定活跃 assistant turn。建连预算独立为 15 秒；连接成功后，
steer 请求再独立等待五秒响应，与 UI 一致。建连超时回退后，晚到客户端不得发送。
远端启动或投递未确认，且没有
执行端接管恢复时，只把仍为 `pending_apply` 的消息转为普通派发。此处优先保证可用性：
确认丢失可能导致重复的下一轮，但 RPC 未到达时消息不能永久滞留。绝不重发 steer，
也不取消目标；执行端已经写入的开始或终态保留。空闲目标、没有活跃 turn 证据和
恢复重放仍走普通派发；远端遗留的待 steer 消息直接提升，不再发送 steer。证据：
`apps/cli/src/commands/session.ts` 中的 `sendSessionChatResult`、其测试
`session-default-fallback.test.ts`，以及 `apps/cli/src/orchestration/coordinator-workflow.ts`
中的项协调。远端回退取舍见[决策记录](../.agents/notes/implemented/feature/2026-11-02-cross-machine-agent-steer.zh.md)。

## 协调多个会话

一个 Agent 在多台 Machine 上协调十几个长时间运行的会话。它需要知道每个会话在做什么、
委派的工作为什么停了，而不必通读完整记录或去 Machine 上查进程。Lody 负责让这些状态
可观察；两项工作是否重复由协调 Agent 自己判断，因为任务无法枚举成固定的 key。Lody
不认领任务、不加锁，也不以重复为由拒绝发送。

- **按 PR 反查。** `lody_session_list` 可按 PR 链接或编号过滤，使用会话元数据
  `pullRequests`，不打开会话房间。
- **身份而非内容。** 列表和状态项带上标题、关联的 PR 和分支，不带任何消息正文：
  消息内容的摘要不得写入会话元数据。
- **实时活动。** `lody_session_status_many` 在查询时向拥有忙碌会话的 Machine 询问
  turn 开始时间、最近输出时间、当前动作和排队输入。这些数据不发布到 presence 通道。
  Machine 无法回答时，状态保留现有的 `idle`/`busy`，活动为 `unknown`。
- **发送者来源。** Agent 发出的输入在交给目标 agent 时带一段 Lody 说明，写明来源
  会话并声明它不是人类输入；当发起方与目标会话不在同一台 Machine 上时，头部同时说明
  目标机器上的本地 `file://` 路径对发起方不可达。人类输入不变。说明在执行时由记录的作者生成，不写入历史。
- **引用原话。** Agent 转述人类指令时可以引用原消息，Lody 附上从历史核对过的原文及
  其记录的作者。无法解析的引用标为未验证转述照常投递，而不是被拒绝。没有委托 token。
- **失败原因。** 失败的目标保留顶层错误码，并附加带类型的原因：额度耗尽及来自既有
  容量观测的恢复时间、Machine 离线、用户停止，或附带原始信息的 agent 错误。无法分类
  的失败归为 agent 错误，从不猜测原因。
- **结果时间。** 完成结果带上输入的发送时间，以及期间目标又收到了几条输入。Lody 不
  把结果标为已作废；是否过时由协调 Agent 判断。
- **历史读取。** `lody_session_history` 接受 `direction`（默认 `backward` 从新到旧分页，
  或 `forward` 从最早开始）、`role`、`since`、`maxChars`、`maxTokens`（默认 8,000、上限 32,000）
  和 `format`（`json` 或 `compact`）。当 Turn 记录了结束时间时，历史条目同时提供 `timestamp` 与
  `completedAt`。分页模式会对 `system` 的 `operation_completion` 做摘要而不是内联原始 JSON。游标保存绝对位置，后来的
  输入不会让分页错位。超过 `maxChars` 的文本被截断并带上 `truncated` 与原始长度，
  而不是被丢弃。`turnId` 从字符 `offset` 起读取单条记录，而不是读取一页。被截断的
  Operation 输出预览会写明省略的范围，以及读回该范围的 `turnId`/`offset` 读取方式，
  因此结果的任何部分都不会无法读取。
- **回合中可见性与已读去重。** 当发起方会话存在未认领的已完成 Operation 时，`lody_session_status_many`
  在对应目标项上附带 `unreadCompletedOperations`，且非错误的 Session MCP 工具回复会附加一条紧凑的
  `[Lody Inbox]` 文本块。通过 `lody_operation`（`action: "get"`）读取已终态 Operation，或通过
  `lody_session_history` 完整读取某条未认领 Operation 全部成功项的助手回复后，该未认领 Inbox 行会自动标为已消费，
  避免回合结束时再触发重复唤醒，同时保留 Operation 快照供随时查询。自动投递批次预览采用结构化头部加未转义正文排版。
- **短会话 ID。** 工作区内唯一的会话 ID 前缀解析为该会话。有歧义的前缀以
  `SESSION_ID_AMBIGUOUS` 失败，并列出最多八个带 ID 和标题的候选。
- **排队输入。** 请求方可以列出、撤回或替换自己尚未开始的排队输入。已开始的输入
  返回 `ALREADY_STARTED`，这条路径从不取消它。
- **Machine 资源。** `lody_catalog` 的 `machines` 操作报告 agent 额度及恢复时间和磁盘用量。恢复时间已过的额度窗口不再代表当前用量，因此不列出。Lody
  不管理也不报告 agent 自己持有的锁。

这些新增能力通过设计避免错误，而不是增加关卡。不确定的观测降级为 `unknown` 或提示
字段；只有无法完成的请求才失败。新的失败原因是带标签的 Effect 错误，只在 MCP 边界
序列化为 `{code, cause, retryable}`。

不在范围内：Lody 管理的资源锁、复审提示词模板（Agent Role 已带固定指令）、先存档
再取消的接口，以及修改完成结果输出（它已不含工具调用）。

## 会话创建配置

编排 Agent 可以通过 `lody_session_create`（单条或批量模式）
选择目标 Agent 公布支持的配置，无需创建 Agent Role。可选的 `modeId`
使用 ACP mode id；`configOptionValues` 使用真实 option id，值为字符串或布尔值。
所有公布的 option 均可选择，包括没有类别的权限项。发现接口返回 mode 和 option
的 id、类型、可用值，不返回当前值或启动配置。

创建复用 CLI 的目标能力校验。不支持的 mode、未知 option id 和非法值，在单个
Operation 接受前被拒绝；批量各项失败仍彼此隔离。批量 defaults 与 items 浅合并，
item 的 map 整体替换 defaults map。Raw options 保持 CLI 现有继承合同：提供的
map 整体替换继承 map。显式 raw mode/model selector 覆盖继承的标量 selector。
省略两个新字段时，保持已有继承和受支持的内置默认值。

显式语义 model、reasoning、Fast 和 Plan 保持既有优先级，解析不得丢掉无关 raw
option。独立 Plan option 可以与权限共存。旧式 Plan 若占用 ACP mode `plan`，
则拒绝不同的显式 mode，不能静默覆盖。显式 Role 仍具有完整优先级：手填目标和
配置字段在能力校验、命令身份和派发前被忽略。

CLI `lody session create --agent-role <idOrName>` 按固定 id 或唯一名称解析同一
目录中的 Role。Role 的 machine、代理配置、运行配置和 Prompt 前缀具有优先级；
被覆盖的手填参数会以警告形式报告，`--repo`、`--local-project`、`--branch`、
`--worktree` 等工作上下文参数仍然有效。

显式权限可能宽于父会话。调用方必须遵守获得的用户授权。本接口不新增权限等级、
升级审批政策，也不形成相对 CLI 创建路径的安全边界。通过 `lody_session_chat`
修改已有会话不在本次范围。

显式 selector 参与 canonical command 指纹。Map 键顺序变化仍是同一请求；已接受
Operation id 下更改选择返回 `OPERATION_ID_REUSED`。接受时冻结各目标的有效派发
配置。重试和恢复使用冻结配置，不重新计算 requester 默认值或 Role 配置。
有效继承的 mode/model/options 保留内部来源；重放保留兼容值、丢弃不兼容的继承值，
即使目录新鲜度未确认也不改变该行为。当前显式选择仍须严格校验。首次校验和冻结
重放时，effort 与 Fast 都使用最终目标模型。

内部合成的内置模式保留独立来源，避免把回退默认值误判为用户显式选择。固定
UserTurn 写入前，根据可用能力重新推导默认值。物化中断后的重放仅保留冻结的
继承或合成来源能够产生的已有值，不改写历史，也不放宽完整的不可变输入身份
校验。来源字段不属于公开 MCP 输入或会话历史。旧的继承默认值标记仍可读取，
无需存储迁移。

## 运行时拒绝模型

请求被接受后，如果 agent 拒绝所请求的模型，必须产生 GUI 可见的
`agent_warning`，标明被拒绝的模型；Codex 和 Claude 同样适用。创建会话及后续
Turn（包括 resume）均遵守这一规则，无论模型通过 `modelId` 还是 agent 公布的
config option 传入。运行时状态仍反映 agent 确认的实际模型。报告复用现有异步
警告路径，不中止 Turn，也不保证在 prompt 开始前完成显示。

## 冻结 turn 输入

带 Role 的首次启动失败后，即使重试走不同执行路径，也必须保留已接受的指令和附件。
turn 的 `inputConfig.prompt` 是有效的冻结文本，包含接收时组合的 Agent Config 和 Role
指令。`inputBlocks` 保留用于展示、编辑的原始文本及用于执行的结构化附件；原始文本不能
覆盖冻结 prompt。

create、continue、steer 和恢复使用同一解释规则。Role 身份、revision 和 snapshot 仅记录
来源，不要求重新解析当前 Role。缺少 prompt 的旧输入从已有 blocks/history 派生文本；
显式空 prompt 表示没有执行文本，可以携带附件。运行时指令、附件落地和历史回放与冻结任务
分离，因此整个 provider 请求不要求字节完全相同。

## 本地与云端执行

OSS 的 Agent Role mention 必须无需 Lody 账号、无需经过产品云端认证请求即可
创建工作。Session/catalog MCP 调用进入持有本地 workspace 的 daemon，由正在
执行的 Turn 提供身份，校验精确的本机与项目，并运行与 Cloud 共用的 Role 解析
和持久化 Operation 状态机。支持已注册的本地项目和普通聊天；托管仓库上下文
仍不可用。

Turn 结束后，Agent 可能被自己的后台任务、定时唤醒或 cron 唤醒继续工作。在 Stop、
Agent 退出或被替换、协作停止或下一个 Turn 之前，这个 Agent 的调用代表最近一个未被
Stop 或取消的 Turn，沿用该 Turn 冻结的身份。只有这个 Agent 持有会话的工具绑定，所以
Lody 不要求它报告自身活动；Codex 等 provider 不报告。

恢复使用冻结的 prompt、Role revision 和派发配置。重放缺失的目标输入前，OSS 以及
经本机 daemon 同一 repo 写入的 Cloud 同机目标通过确认权威 daemon repo（`repo.flush()`）
并在已有创建 claim 下重新检查固定 Turn；Cloud 跨机或本地尚无元数据的目标仍需确认
远端 Streams 文档追平（取舍见[决策记录](../.agents/notes/implemented/architecture/2026-11-21-cloud-same-machine-recovery-authority.zh.md)）。
Cloud workspace 不能把云端断连当成跨机目标或未校验跨账号访问的
权限依据。完成结果在同一 Operation 事务内直接写入原生 Inbox，执行遵循下方消费规则。
此次改动本地持久存储，不改托管 API。

## 启动时 Inbox 数据库不可用

打开或激活 Inbox 失败不能阻断工作区启动和普通人类对话。通过现有运行时 warning
通道提示降级；依赖 Inbox 的 Agent 任务和自动续跑调用返回明确的不可用错误，
不访问该数据库。coordinator 持有有上限的退避恢复，并在关闭时取消；schema/protocol
不兼容时不自动重试。恢复保留已有提交证据，绝不重放结果未知的输入。鉴权、E2EE
以及本地／云端边界保持不变。

## 幂等消息消费

Operation 完成回执持久入队并携带唤醒资格。会话空闲、未暂停、没有活动执行及已接受的排队输入时，一个可唤醒回执即可产生持久自动派发意图。忙时等当前执行交还槽位；Stop 后等新的用户输入或 Agent chat 输入。回执与空闲派发意图在同一完成事务保存，重开无需新事件即可恢复未提交意图。Agent 发起的回合不发用户完成通知，但仍产生 Operation 回执及其唤醒资格。

唤醒资格与批次成员分开：一个可唤醒回执带上同一会话／用户队列中全部未消费、未认领结果，包括被动结果。认领批次时才取当前水位并固定成员；认领前到达的一起合批，认领后到达的进入下一批。重复回执／释放不产生重复执行，空队列不启动；已提交或提交未知成员不能再次进入批次。

Stop、新输入接受和实际提交使用同一个会话准入。支持 Inbox 的 Stop 先持久暂停，取消此前排队输入的执行资格并保留其历史。暂停只阻止自动完成回传唤醒；Stop 之后由用户或其他会话的 Agent chat 发来的新输入同级处理：照常接受、解除暂停并携带已保存结果，旧指令需重新发送才执行。来源回执只决定输入是否记为 human。失败退出本身不触发续跑；槽位退役后，新可唤醒回执可以触发执行，后续轮次继续遵循回执驱动规则。

无法确认资源释放时，不阻塞后续输入。中断的执行直接退役，旧输入以结果未知结束且不重放，清除历史阻塞并保留排队工作。给出提示并在后台有上限地清理；清理失败不能阻止发消息或关闭。终止失败的 Agent 不得复用：移除旧 Session，下一轮新建 ACP。启动退役时没有历史写入路径可以只记警告。清理状态永远不参与准入判断，也不需要离线人工确认。

自动批次给提交前接受的新用户输入让位，成员与新绑定原子转移；正在准备的普通用户输入不因后来排队的新输入被取消。提交栅栏与实际 transport 启动间不释放准入，也不插入异步检查。Stop 后新输入解除暂停不能复活已取消的旧执行。执行 ID 与排队输入 ID 独立。

批次成员与 batchId 固定。用户 prompt、附件、配置及深度独立，结果作为资料块；自动续跑深度保留当前输入与成员的最大深度，不额外加一。禁止零成员自动批次。预览 64 KiB，完整内容通过绑定当前会话与用户的只读批次分页读取，每页至多 128 KiB；大单项用有序 JSON 分片，不另开模型轮次。

跨过提交栅栏后状态不明即 unknown，不能重发；用户消息只要携带批次，也禁止整份 stale-ACP 重发。失败写入只重试结算。原始请求与资源的真实释放不同于取消等待者或关闭 Scope；保留完整失败和共享关闭回执；恢复只使用旧句柄，不阻塞后继。

升级保留已发布的 Operation、作者／输入快照、任务恢复状态和退役 ID；未完成的 Operation 继续协调。只删除逐 Delivery 的存储和执行接口及未被新批次使用的兼容结果副本，旧完成通知积压不导入、不重放。当前 Inbox 的暂停、资源所有权、未知／已提交批次证据仍保留；删除数据不代表物理资源已经释放。Schema/protocol v2 要求 host launch v3；受支持启动入口先结束旧 Worker，再移交所有权，并在访问存储前拒绝旧契约。被动结果数据不算正在执行的工作。普通不带批次的用户恢复、当前 Operation ID 退役及整树停止规则保留。

新 Stop 发送方先核对目标机器的 Inbox v2 能力；没有该能力时省略 cancelId／pauseInbox，持久兜底使用原始 assistant Turn ID。新 CLI 将没有暂停协议字段的旧 Stop 作为普通执行取消，不设置旧客户端无法解除的持久 Inbox 暂停。缺失来源回执的输入仍不能猜成 human；支持 Inbox 的 Stop 保留上述暂停规则。

## 实现证据

实现检查位于 `apps/cli/src/mcp/lody-mcp-server.ts`，共享上限位于
`packages/shared/src/session-orchestration.ts`，可执行 Operation 模型位于
`apps/cli/src/orchestration/operation-model.ts`。

消费和保留策略位于 `apps/cli/src/orchestration/operation-store.ts`，续接提交位于
`apps/cli/src/session/session-execution-service.ts`，协调恢复位于
`apps/cli/src/orchestration/operation-coordinator.ts`。对应测试覆盖连接失败、claim 和结算
竞争、重启以及结果过期。

`coordinator-workflow.ts` 的 `followSteerHandoff` 依据回复中记录的交接结果追踪后继输入。
仅旧格式回复通过 `findSteerSuccessor` 查询 `steerOperationLedger`。
`operation-coordinator.test.ts` 覆盖两种格式。
投递回执由 `apps/cli/src/commands/session.ts` 中的 `deliveryFromSteerResponse` 映射，
由 `session-default-fallback.test.ts` 覆盖。

“协调多个会话”一节的工具位于 `apps/cli/src/mcp/lody-mcp-server.ts`（拉取请求过滤、
短 id、历史分页、引用、`lody_session_queue`）。实时活动、发送方标头和排队输入撤回由
所属机器在 `apps/cli/src/lib/message-handler.ts` 中应答，受 `sessionLiveActivity`、
`machineDiskStatus` 和 `sessionInputWithdraw` 协议能力控制；旧机器降级为 `unknown`
或错误结果。额度和磁盘来自 `apps/cli/src/lib/resource-discovery.ts`。一项仍未实现，
因为它要在严格校验的同步结果里加字段，旧客户端会拒绝：完成结果中的后续输入计数。
撤回已开始的输入返回 `already_started` 结果而不是错误码。尚未进行多机器新旧版本混跑。

本草稿记录将上限改为 16 的请求。依赖安装后仍需补充运行时和已发布客户端
验收。

## 用户终止整棵对话树

关联对话树提供需要二次确认的整树终止操作，范围遵循创建与包含关系。
持久化、由用户控制的停止状态阻止执行、MCP 委派和自动回传唤醒，直到用户明确恢复协作。
运行中的回合沿用正常取消流程；待处理输入保留但不提升执行。
晚到的完成结果保留，并记录 `COLLABORATION_STOPPED`；恢复后不重放该续接。
快照之后创建的后代继承祖先停止状态。仅通过 MCP 联系的无关已有对话不在此范围内。

界面写入状态前，所有目标机器必须声明支持此能力。离线机器收到状态后才会执行停止；
界面不得承诺所有机器同时停止，也不回滚已经完成的操作。

## 用户停止被委派的工作

用户手动停止目标对话中被委派的那条输入后，该目标以取消状态结束，仍可查询；但它的取消不会自动回执给发起 Agent，也不会随之后的用户或自动批次派发。重启和 deadline 协调均不能补发。目标中后来的新用户消息属于独立工作，不恢复这条回执。批量 Operation 只从自动回执中排除被手动停止的目标，其他目标照常回传；全部被排除时，不产生回执或唤醒。错误、超时与发起方明确取消 Operation 的行为不变。

## 子任务与独立对话创建、未读抑制与显式标记已完成

- **回执对称性（`standalone: true`）**：默认情况下，`lody_session_create` 在当前对话下创建子对话并把完成回执返回给发起方。传入 `standalone: true` 会创建不等待回执的顶层独立对话（`parentConversationId: null`、`_lodyStandaloneCreate: true`，仍保留 `openedBySessionId` 来源）：目标输入落盘后 Operation 立即完成，不等待回复也不向发起方 Inbox 派发唤醒。`standalone: true` 与 `useCurrentSessionAsParent: true` 及 `parentConversationId` 互斥，且跳过 Role 默认同机自动开 Tab 的规则。
- **显式父子关系调整（`parentConversationId`）**：`lody_session_create` 支持 `parentConversationId`（`SessionId | null`，与 `useCurrentSessionAsParent: true` 和 `standalone: true` 互斥）在创建时指定逻辑父对话或独立创建。`lody_session_manage` 提供 `action: "set_parent"` 供事后挂载、改挂或脱离（`null`），遵循 [Session 关系](session-relations.zh.md) 的共享校验规则；`lody_session_list` 新增 `parentConversation` 过滤条件及 `parentConversationId`、`settledAt` 字段。
- **Agent 消费回合的未读抑制（`unreadMessageAt`）**：存在 Agent 回执消费方的回合（子任务创建及 `lody_session_chat`）完成时仍推进 `lastMessageAt`，但保持 `unreadMessageAt` 静默（保留此前已有的人类未读水位，不会抹除既有未读）。此类回合正常完成不点亮人类未读红点，但等待授权/提问（`Waiting`）与失败回合（红色感叹号 `hasFailedTurn`）仍会展示；独立创建（`_lodyStandaloneCreate: true`）以及人类发送的消息正常推进 `unreadMessageAt` 并点亮未读。
- **显式标记已完成（`lody_session_manage(action: "settle")`）**：仅当用户明确要求时，Agent 才可将单个或最多 20 个对话（省略目标时默认当前对话）标记为已完成，写入 `settledAt = max(serverNow, lastMessageAt)` 并清除 `snoozedUntil` / `focusRestoredAt`。若对本机仍在运行的会话执行 settle，daemon 会在该回合结束时补写 `settledAt`，避免落盘时间将其弹回「进行中」。Node.js daemon、CLI-rs daemon 与 Rust engine（`lody-app-server`）的 MCP 服务说明、工具摘要与帮助均明确要求 Agent 不要自动将已完成的子对话标记为已完成，以便用户在「进行中」查看结果（[决策记录](../.agents/notes/implemented/feature/2026-12-06-orchestration-hierarchy-and-unread.zh.md)）。
