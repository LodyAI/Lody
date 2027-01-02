# 拒绝发包前 ACP 断连静默返回并在恢复时补发未送达轮次

Status: implemented
Translation: current

[English](2026-12-31-pre-submit-disconnect-and-undelivered-turn-replay.md)

## 摘要

当 ACP 连接器在 `createSession` 之后、进入 `AgentClient.prompt()` 之前退出时（实测发生在
2.5 秒图片块构建窗口内，`sorbet-acp-connector` 因 `service_updated_versions` 热更新退出），
`AgentClient.prompt()` 过去会静默返回 `undefined` 而非抛错。`SessionExecutionService`
将其当作正常静默完成（误报 `agent_no_output`，或在未接线内容观察器时将 Inbox 批次误判为已结算），
跳过了 stale-ACP 自动重连，并留下指向远端空会话的 `meta.acpSessionId`，导致后续 `continueSession`
走 `resume` 时跳过历史补发而失忆。现在 `AgentClient.prompt()` 在传输层已断连或 V1
`connection.prompt` 返回 `undefined` 时显式抛出 `AgentPromptDisconnectedBeforeSendError`，
`startSession` 对普通首轮接入与 `continueSession` 一致的单次发包前断连自愈，且 `continueSession`
在元数据存在历史失败或未完成启动信号时流式折叠历史：远端尚无任何已送达轮次的空会话补发全量历史，
已有已送达轮次的会话仅增量补发最后一次已送达轮次之后的失败用户轮。补发仍为受字符预算约束的最佳努力文本重建。

## 问题与 TLA-ts 形式化验证发现

使用 TLA-ts 对回合提交、切 Agent 交接（handover）、Inbox 批次与多轮 `continue` 状态机进行模型检验，
暴露出四处相互叠加的缺陷：

1. **断连传输上的静默 `undefined` 返回**：`AgentClient.prompt()` 在 `this.transport.kind === 'disconnected'`
   或 V1 `connection.prompt()` 返回 `undefined` 时直接返回 `undefined`，使上层走入正常完成分支并误报
   `agent_no_output`（或在无观察器时错误结算 Inbox 批次）。
2. **调用前置位 `promptStarted` 造成投递状态歧义**：`SessionExecutionService` 在调用 `agentClient.prompt()`
   之前就设置 `runtime.promptStarted = true`。若直接抛普通断连错误而不带「发包前未入队」证明，
   `classifyTurnSubmissionFailure` 会给出 `provablyNotInserted: false` 与 `isAmbiguousTransport: true`，
   导致 `pendingAgentSwitchHandover.stage = 'prompt_submitted'` 无法回滚且不记录 `notSubmittedAcpSessionIds`，
   同时将 0 字节未发出的 Inbox 批次标记为 `'unknown'` 而非 `'not_submitted'`。
3. **首轮 `startSession` 缺少 stale-ACP 自愈**：`continueSession` 为普通回合包装了
   `promptWithStaleACPRecovery`，而 `startSession` 直接调用裸 `prompt()`；附件准备期间连接器退出仍会让首轮直接失败。
4. **`resume` 与存活内存复用下的未送达轮次失忆**：一旦 `meta.acpSessionId` 落盘，`restoreMissingSession`
   走 `restorePlan.kind === 'resume'` 即跳过 `buildHistoryReplay`，无论该 ACP 会话从未收到过任何轮次，
   还是第 $N \ge 2$ 轮在到达已持有前序历史的 ACP 会话前失败。

## 决策与被否决的备选方案

- **具名发包前断连错误（`AgentPromptDisconnectedBeforeSendError`）**：消息前缀保持 `'ACP connection closed: …'`
  以便 `isAgentDisconnectedError` 与 `shouldRecoverStaleACPConnectionPrompt` 识别为传输断连，同时由
  `classifyTurnSubmissionFailure` 归类为
  `{ disconnectedTransport: true, provablyNotInserted: true, isAmbiguousTransport: false }`。
  请求已发出后的在途断连保持原有的 `transport_ambiguous` 判定不变。
- **有界的首轮 stale-ACP 自愈**：`startSession` 在与 `continueSession` 完全一致的门控条件下（仅普通回合，
  排除加密执行、Inbox 批次、凭据持有人切换、活跃 handover、`transport_ambiguous` 及已产生 ACP 事件的回合），
  通过 `retireSessionForReconfiguration` 与 `{ ...sessionConfig, resume: true }`（复用已准备好的工作目录而不重跑
  worktree setup 脚本）执行至多一次重建重试。
- **从持久化历史推导送达状态，否决「普通首轮延迟持久化 `meta.acpSessionId`」（方案 A）**：模型检验否决了仅靠
  `deferAcpSessionIdPersistence: true` 延迟落盘的方案，原因有四：
  1. 当首轮因不杀进程的入队前拒绝（如 `rejected_before_insert` 或配额耗尽）失败时，`SessionManager`
     仍保留内存挂载实例；第 2 轮直接复用 `readySession` 而不进 `restoreMissingSession`，依然向空会话裸发 `"continue"`。
  2. 在 V2 `transport_ambiguous` 或 V1 同步返回 `Promise` 时落盘，仍会在管道于 Agent 入库前断开时把空会话 ID 落盘。
  3. 仅延迟首轮落盘无法解决第 $N \ge 2$ 轮投递前失败后的增量上下文丢失，且会影响首轮运行期间基于 `SessionMeta` 的活跃分叉源读取。
  4. 基于持久化历史流式折叠推导（在 `meta.lastHandledUserMsgId` 已存在且 `meta.lastFailedUserMsgId` 为空时以 $O(1)$
     直接跳过，并辅以有界的 $256 \times 64$ 内存 V2 `inserted` 集合覆盖入库后零事件崩溃）无需任何 schema 变更，
     且能追溯修复此前失败原因非 `agent_no_output`（如 `acp_quota_exhausted`、`agent_disconnected`）的已落盘空
     `acpSessionId` 会话。历史 `agent_no_output` 通知仍按已送达处理，因为持久化历史无法区分修复前的静默 `undefined`
     返回与真实的上游静默完成。

本记录与[凭据过期上下文恢复决策](2026-09-09-oauth-expiry-context-loss.zh.md)、
[陈旧 ACP 替换的回合归属](2026-10-17-stale-acp-recovery-turn-ownership.zh.md)及
[静默回合内容观察](2026-10-26-silent-turn-content-observation.zh.md)互补。

## 故障隔离与影响半径

- **触发条件与传播范围**：仅在 ACP 子进程于 `AgentClient.prompt()` 写请求前退出/关管道，或历史存在未送达失败轮次时触发。
  `SessionExecutionService` 是全仓唯一的 `AgentClient.prompt()` 生产调用方。
- **恢复归属与重试上界**：stale-ACP 自动恢复每轮严格上限 1 次，复用 `retireSessionForReconfiguration`
  使失败清理继续归属回合既有的断连终结器；持续断连在第 2 次失败后记录 `agent_disconnected` 并经 `releaseVisibleTurn` 释放槽位。
- **门控与内存上界**：`buildUndeliveredHistoryReplay` 不引入任何网络或同步等待，健康会话经 `SessionMeta` $O(1)$ 跳过，
  `foldHistory` 期间仅保留最后一次已送达轮次之后的尾部失败用户条目，存储读取异常记录告警并返回 `null` 放行当前对话，
  `confirmedInsertedUserTurns` 严格限制为最多 256 个会话、每会话最多 64 个轮次 ID。

## 验证

- `apps/cli/tests/agent-client-plan-mode.test.ts` 验证 `AgentClient.prompt()` 在进程异常退出后及 V1
  `connection.prompt()` 返回 `undefined` 时抛出可识别的 `ACP connection closed` 错误。
- `apps/cli/src/session/turn-prompt-lifecycle.test.ts`、`apps/cli/src/session/session-agent-switch.test.ts`
  与 `apps/cli/tests/session-execution-service-turns-part-2.test.ts` 验证 `AgentPromptDisconnectedBeforeSendError`
  归类为 `provablyNotInserted`，Inbox 批次落为 `not_submitted` 与 `agent_disconnected`，且 handover 回滚
  `stage = 'prompt_submitted'` 并写入 `notSubmittedAcpSessionIds`。
- `apps/cli/tests/session-execution-service-startup-part-2.test.ts` 验证 `startSession` 在 `buildAcpPromptBlocks`
  期间进程退出时原地自愈首轮、第 2 轮向存活挂载或 `resume` 的空 ACP 会话补发首轮历史、第 4 轮在已建立历史的会话上仅增量补发失败的第 3 轮而不重复前序轮次，以及第 4 轮成功后第 5 轮不再重复补发。

未验证：打包桌面端下的真实 `sorbet-acp-connector` 热更新竞态，以及跨 CLI 守护进程完整重启的 V2 入库后零输出崩溃（重启后内存
`confirmedInsertedUserTurns` 清空，持久化历史无法区分零输出 `inserted` 崩溃与入队前断连）。
