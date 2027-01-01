# 重启后继续被中断的回合

Status: draft
Translation: current

[English](interrupted-turn-continuation.md)

## 场景

用户让 Agent 执行长任务。执行期间，桌面端更新并重启、机器重启，或 Lody 和 Agent 进程被终止。此前，Lody 再次启动时会将输入标为已结束、结果未知，并记录没有重试。会话只留下部分输出，用户需要逐一手动发送 `continue`。

## 决定

负责人于 2026-11-19 选定，因这些原因中断的回合在下次启动后自动继续，不区分进程退出原因。

- **原输入不重放。** 保留其结果未知、已经结束的状态。遵守 [Inbox 不重放决定](../.agents/notes/implemented/architecture/2026-10-12-operation-inbox.md)和[重启时的收尾规则](../.agents/notes/implemented/bug-fix/2026-10-29-inbox-no-durable-block.md)。
- **创建一个新的续跑输入。** CLI 按正常流程恢复 Agent。支持 `session/load` 时使用该接口，否则沿用历史恢复流程。Lody 发送一条在会话内可见的消息，全文只有用户通常会手动发送的 `continue`，遵守 [Agent 文本规则](../AGENTS.md)。
- **最多一次。** 续跑本身若再被中断，不会递归续跑，避免反复崩溃时不断重新启动。
- **用户优先。** Stop、已暂停的 Inbox、归档、删除或在续跑启动前已接收的新人工输入都会取消续跑。与普通消息一样，续跑排在已有的待处理输入之后。

负责人接受 Agent 从中断时的状态继续操作的风险，例如某个文件可能只写了一半。

## 持久化前提

CLI 接收输入后，即使进程被强制终止，用户仍要能在会话列表中找到并打开会话。loro-repo 默认延后 5 秒保存元数据，强制终止时可能保留了历史却丢失会话列表项。负责人于 2026-11-19 确定本地增量写入无需这个延迟。两端仓库都改为立即保存元数据，由 `LODY-TURN-005` 验证。

## 待确认问题

- 如何在界面上标识 Lody 发送的 `continue`。
- 远程机器重启或云端会话能否继续其他设备发起的回合。
- 被中断的定时任务应当续跑还是等下次调度。
- 是否要为这种输入单独放宽自动工作不能授权恢复的准入规则。

## 证据

- 初始调查检查了 `apps/cli/src/orchestration/inbox/sqlite.ts` 的启动收尾、`apps/cli/src/orchestration/README.md` 的不重放约定、`packages/components/src/providers/workspace-writer-impl.ts` 的启动顺序，以及 loro-repo 0.25.1 的 `MetaPersister`、`apps/cli/src/lib/loro/doc.ts` 和 `packages/components/src/providers/create-workspace-runtime.ts` 的默认延迟。
- 当时的实测中，直接终止进程后，`repo.sqlite3` 有历史记录却没有元数据。延迟 7 秒再终止时，元数据在最后一次历史写入后 5.2 秒出现，重启后能看到会话。
- 普通调度根据本机的 `processingUserMsgId` 和已结束的 Inbox 输入识别中断。正常退出时，只有仍在运行、用户未叫停的请求才保留处理标记。本机重启前，其他设备可能看到空闲的会话。符合续跑条件时，CLI 先保存续跑输入，再清除处理标记。写入失败时仍可根据标记恢复，回执丢失时可按同一个 ID 找回正文。Roost 绑定匹配时，收尾会一起取消原输入并结束回复。系统输入使用 `lody-continue-<interrupted id>`，沿用原 Agent、模型、模式、选项、MCP 和角色配置，由普通调度执行。原输入已是续跑、续跑已存在、会话归档或删除、有更新的激活或排队消息时，均跳过创建。
- 已发布的 Roost Steer 在 [Inbox 收尾](../apps/cli/src/orchestration/README.md#roost-turn-settlement)时把原激活 ID 存在本地中断记录中。即使处理标记已清除，迟到的输入或再次重启仍能使用这一证据。提交前始终优先处理 Stop 和新请求。[原生恢复测试](../apps/cli/tests/roost-session-backend-contract-queries-part-2.test.ts)重新打开已提交的状态，核对实际发给 Agent 的请求。
- 当前界面将系统发送的 `continue` 显示得和人工输入一样。自动 Inbox 批次不会续跑。加密工作区中，Lody 无法代替用户签名，仍会提示重新发送。请求开始前正常退出不会续跑，请求已结束但尚未清除处理标记时崩溃仍可能触发一次续跑。远程机器只继续本机中断的回合，定时任务按记录的输入继续。
- 既有验证包括 `apps/cli/src/session/interrupted-turn-continuation.test.ts` 的机器归属、文本、作者、配置、至多一次和用户优先规则，`apps/cli/tests/session-execution-service-inbox.test.ts` 的退出行为，以及 `apps/cli/tests/session-execution-service-turns-part-2.test.ts` 的启动收尾。桌面旅程 `e2e/src/specs/turn-lifecycle.spec.ts` 中的 `LODY-TURN-001` 到 `005` 曾通过。禁用续跑后，正常重启的 `LODY-TURN-003` 和强制终止进程树的 `LODY-TURN-004` 会失败。
