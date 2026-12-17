# 自动对账移动端未确认的 Outbox 与排队发送消息

Status: implemented
Translation: current

[English](2026-11-29-mobile-outbox-auto-reconciliation.md)

## 摘要

iOS 与 Android 原生客户端在发送对话消息时偶发无限卡在 `"正在确认发送结果…"`（`phase = "unknown"` 或 `"uploaded"`），即使重启 App 也无法恢复；在排队消息（`排队消息`）场景下问题更严重——一旦 `mq` 已投影出排队条目，对话流会隐藏未确认消息的恢复入口，而持久化的 Outbox 记录仍持续锁死输入框发送按钮。双端现已对前台与后台处于不确定状态的 Outbox 记录执行有界、绝不重放写入的 `retryPendingInput` 自动对账，将 iOS 进入桥接通道前的未就绪拒绝保持为 `not_sent` 而非 `unknown`，为前台 `previous_input_pending` 等待增加上限保护，并在对账确认 `:meta.messageQueueUpdatedAt` 或完成结算前始终在对话流中展示未确认／失败排队消息的操作入口。

## 决策

- **有界且不重放写入的 Outbox 自动对账（`OutboxDispatcher.swift`、`SessionOutbox.kt`、`network.mjs`、`SessionController+Send.swift`）**：
  - *触发条件*：Outbox 记录进入 `unknown` 或非引导类 `uploaded`（例如 `sending` 期间 App 挂起／被杀、桥接 `send_timeout`、WebView 重建，或在写入 `:s:<id>`／`mq` 后更新 `:meta` 派发指针失败），或前台 `waiting` 记录发现其 `sendId` 已存在于本地缓存会话条目中。
  - *影响范围*：严格局限于当前会话的 Outbox 槽位，不影响其他会话、输入框未发送草稿或正在执行写入的 `sending` 任务。
  - *恢复与依赖边界*：前台（会话 `live`）与后台（目录已连接且未超后台并发槽位）均先调用 `ensureSession` 再调用 `retryPendingInput`，每个在线／连接周期最多自动尝试 3 次（`0 ms`、`1 s`、`2 s`），退避等待期间释放 `inflight` 使本地移除操作保持即时可用，且仅在切换新 `sendId` 或发生离线到在线重连时重置配额。结果按精确 `sendId`/`turnId` 原子收敛：`settled` 移除记录，`accepted` 解锁发送框（设置 `rpcAccepted = false` 且不虚构运行计时），`queued` 在补写 `:meta.messageQueueUpdatedAt` 后转为 `queued`，`not_saved` 转为保留原内容与 ID 的可重试 `failed`，`terminal` 分配全新 UUID 并转为可重试 `failed`。
  - *基线行为与风险控制*：此前双端从不自动调用 `retryPendingInput`，且 `OutboxRecord.restore`／`SessionOutbox.loadInitial` 在重启后原样保留 `unknown`，导致 `:meta.latestUserMsgId` 或 `:meta.messageQueueUpdatedAt` 缺失时在线电脑端守护进程永远不会被唤醒。自动恢复仅调用只读核对并带新指针保护补写 `:meta` 的 `retryPendingInput`，绝不重新追加历史或 `mq`。
- **防止 iOS 通道调用前的就绪门禁误入 `unknown`（`DataRuntime+Sessions.swift`）**：在真正调用 `channel.call(SendTurn)` 之前的 `not_ready` 与 `invalid_params` 检查统一返回规范的 `{"state":"not_sent","reason":"session_not_ready"}`（或 `"invalid_params"`），避免因抛出异常在 `started = true` 后被误判为 `unknown`，也避免返回已本地化文案导致后台 `session_not_ready` 等待失效。
- **恢复 Roost 待确认输入并补写非直派指针（`cloud-runtime/src/runtime/{index,session}.ts`）**：`watch('meta')` 在 `meta` Flock 副本发生替换或从不健康／流读取失败恢复时重新唤醒 `resumeAcceptedInputs`（不再局限于首次 bootstrap）；`recoverRoostInput` 在不支持 `dispatchesInput` 的宿主上通过新指针保护补写缺失的 `:meta.latestUserMsgId`。
- **保持未确认排队消息可操作并限制 `previous_input_pending` 等待（`ChatTranscript.swift`、`LodyChatView+Transcript.swift`、`SessionEnvelope.swift`、`ChatScreen.kt`）**：
  - 未确认（`unknown`／非引导 `uploaded`）与 `failed` 的排队消息即使已被 `mq` 投影出 `status == "queued"` 条目，仍保留在对话流中显示气泡与恢复入口（并从被动排队面板去重），杜绝恢复按钮消失而发送按钮被永久锁死。
  - 已确认的 `queued` Outbox 记录在 `queuedMessages`／`status == "queued"` 包含对应 ID 后正常清理，同时将 `"queued"` 移出 `SettledUserStatuses`，确保未确认排队消息必须先经对账补写 `:meta.messageQueueUpdatedAt`。在排队面板删除或立即发送条目时同步清理匹配的 Outbox 记录。
  - 前台 `previous_input_pending` 自动重试受上限（`maxForegroundPendingWaits = 2`／`MAX_PREVIOUS_INPUT_WAITS = 2`）约束，耗尽后转为可重试 `failed` 而非无限占用 `inflight`。
  - iOS 在未处于活跃对账时对可恢复 `unknown` 行显示明确的 `"消息尚未确认 · 核对并继续"`，并在 `pendingRoostInputs` 已携带 `inputState == "unknown"` 或 `inputRetryable == true` 时避免重复生成 `:delivery` 行 ID。

### 被否决的替代方案

- **重启后对 `unknown` Outbox 记录自动重调 `sendTurn`**：被否决，中断的 `append` 可能已在 Loro Streams 或 Roost 宿主落盘，重放 `sendTurn` 会产生重复消息或复活已墓碑化的 ID。
- **只要 `mq` 出现对应条目就立即清理 `unknown` 排队记录**：被否决，`sendTurn` 先写 `mq` 后写 `:meta.messageQueueUpdatedAt`，在对账补写 `:meta` 前提前移除 Outbox 记录会导致空闲在线电脑无法感知排队任务。

## 验证

- iOS runtime 与原生检查：`apps/mobile/ios` 下 `pnpm check`、`pnpm test`（`session-runtime.test.mjs`）、`native.py --case outbox`、`native.py --case chat-delivery`、`native.py --case session-feed` 及 `build.py`。
- Android 镜像 runtime 与 Gradle 测试：`apps/mobile/android/runtime` 下 `npm run snapshot:check`、`npm test`（`create-send-protocol.test.mjs`）、`npm run build`，以及 `./gradlew :app:testDebugUnitTest :app:assembleDebug :app:lintDebug`（`SessionOutboxTest.kt`）。
- 局限：通过确定性合成 Streams／Roost 传输、注入时钟与模拟器／JVM 单测验证，未在真实移动弱网丢包环境下复测。
- 关联 PR：[LodyAI/lody-ios#229](https://github.com/LodyAI/lody-ios/pull/229)、[LodyAI/lody-android#110](https://github.com/LodyAI/lody-android/pull/110)。
