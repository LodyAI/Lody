# 跨机器读取不得长期持有 room，也不得拖垮整条 transport

Status: implemented
Translation: current
Issue: [#2194](https://github.com/LodyAI/Lody/issues/2194)

[English](2026-11-02-cross-machine-read-room-lifetime.md)

## 摘要

Daemon 上的 MCP 读取如果涉及其他 Machine 的数据（不带 Machine 过滤的
`lody_catalog` 的 `agent_roles` 操作、`lody_session_list`、`lody_session_status_many`、
`lody_session_history`），会 join 那台 Machine 的 Flock 或 Session room，并一直保持到进程结束。
如果这个 room 的首次同步始终完不成，每次 120 s 的 `initial_sync_timeout` 都会让 Streams
聚合状态变成 `disconnected`。恢复逻辑随即重连整个工作区、重新 join 这个 room、重扫当前 Machine 的会话，
并跳过云端副作用。这个循环大约每 121 s 重复一次，直到重启。修复限制了这类读取持有 room 的时长，
并且不再把单个失败的 room 当作 transport 断线。大型列表还限制每次允许刷新的 room 数量，
避免首次同步较慢时每个历史会话都留下一个订阅。

## 机制

- Catalog reader 会永久持有每个被请求的 Flock：`held` 没有删除路径，reader 停在
  `Effect.never`，失败后无限重试。
- MCP 读取会话使用 `getOrCreateSessionDoc`。它会把 doc 放进共享且没有引用计数的
  `sessions` 缓存，而其他 Machine 的会话不会被任何逻辑清出缓存。
- `loro-repo@0.25.0` 中，只要任一 room 处于 error，聚合状态就是 `disconnected`。
  `connection-recovery.ts` 把这视为不健康：重连整个工作区、执行 meta-ready 流程，并让
  `isTransportConnected()` 返回 false。
- `streams-crdt@0.19.2` 中 `initial_sync_timeout` 可重试。失败的 join state 不会被释放，
  `repo.reconnect()` 会通过 `rejoin()` 重新启动它。

0.108.x 已有同样的代码；跨机器 Role 和跨机器读取变多后，触发才变得常见。0.109.0 新增的
Streams 补丁只在启用 payload protection 时生效，解释不了 plaintext 工作区的报告。

## 决策

1. **健康状态以 meta room 为准。** meta room 处于 joined 时，聚合 `disconnected` 报告为
   `rooms-degraded`，在恢复逻辑中视为健康：只清扫失败的 room，失败后约 1 s 开始，持续失败时退避到 30 s，
   因此当前 Machine 自己的 room 恢复速度与之前相同。之后聚合状态变成 `connected` 也不会取消这次清扫，
   因为 loro-repo 在任何 join 开始或同步成功时都会报 `connected`，并不重新汇总；只有失败停止 60 s 后才重置退避；不触发 transport 级重连、恢复边沿或 O(rooms) 重扫。控制云端副作用的
   `isTransportConnected()` 在 meta room joined 时返回 true。即使其他 room 让聚合状态变成
   disconnected，`waitUntilMetaSynced` 也照常等待 meta room。adapter 关闭和真实断网都会让
   meta room 一起下线，因此仍走完整的恢复路径。
2. **Catalog 租约改为临时。** metadata 和工作区 Flock 保持 joined。其他 catalog reader 在最后一次
   `hold`/`ready` 调用后 `TRANSIENT_CATALOG_IDLE_MS`（5 分钟）释放。闲置的 reader 不再等待
   baseline，也不再重试。闲置 reader 仍在释放时到来的读取会启动新的 reader，而不是续租正在退出的那个；
   关闭时仍会等待正在退出的释放完成。释放出现 defect 时会在关闭时报告，
   但不会被缓存：下一次读取会启动新的 reader。
3. **读取其他 Machine 的会话改为临时读。** `readSessionDocTransiently` 对已缓存或正在初始化的
   doc 直接读取；否则在该 doc 的本地所有权链下，于 `sessions` 之外打开一个临时
   `SessionDocument`，读完以保留状态的方式销毁。加入云端 room 前先登记，与 renderer 共享。
   首次 history 读取最多等待 8 秒，包括加入过程。同一个 bridge 等满一次后不再重复等待。
   status 和 list 不在前台等待同步。登记保留到首次同步完成或满 150 秒，让 Streams 的 120 秒期限
   有机会走完。立即释放会反复中止慢同步，已结束的轮次也可能一直显示忙碌。执行会话接管、
   renderer 离开和关闭管理器都会取消登记。迟到的加入请求先归还自己的租约，再按当前持有者
   判断能否卸载文档，避免过早卸载触发 SDK 重新绑定。清理失败不覆盖已返回的读取结果。
4. **列表只做观察，当前 Machine 的闲置会话也一样。** 仅限制同时读取的数量，仍可能给每一行留下一个
   订阅。每次扫描轮换选取八个远端候选。加入中的 bridge 占用名额，满额时不排队。
   加入超时后，直到 SDK 返回才归还名额。已知 ID 的读取可以独立加入。
   前台历史请求等待同步时，列表可借用已初始化的只读视图，不需要等待网络。持有者先停止
   出借，等已有读取结束再销毁。列表轮询不延长缓存的空闲期限，也不重新打开清理中的文档。
   导出沿用同一生命周期，仍使用常规同步并报告清理错误。
   Roost 的两次目录调用都携带本次读取意图，防止缓存中的
   读取器隐式回填、续租或无限预热。实时工作、非空队列或最新助手轮次未结束，任一证据
   即可判忙。单个文档读取失败时，保留该项已有的实时证据。
5. **只有能核对版本才缓存忙闲值。** 活跃 Loro 文档在读取前后都不能有未提交事务，操作数与
   frontiers 必须相同。无持有者的明文 SQLite 快照要求摘要相同且没有增量行。并发查询
   同一快照时只解析一次，完成后仅保留忙闲值，失败时丢弃结果。未命中时在
   同一事务读取基底与增量。另一个进程追加内容时，会话元数据和基底摘要都可能不变，
   长期复用闲置内存副本会遗漏这次写入。加密、原生及 Roost 存储继续使用各自的读取边界。

## 备选方案

- **只采用 [loro-streams#440](https://github.com/loro-dev/loro-streams/pull/440)**
  （240 s 超时、超时不可重试）。这只会拉长每轮周期，并改变由谁发起重试。catalog 重试仍会重新
  join，每次失败仍会让聚合状态变成 disconnected，整台 Machine 的影响依旧存在。该 PR 发布后仍值得采用。
- **在 loro-repo 中修改聚合逻辑。** 这是逐 room 状态的长期正确归属，但需要发布 SDK。Lody 侧的
  健康规则不依赖它；即使 SDK 以后单独报告逐 room 失败，这条规则依然正确。
- **MCP 读完后销毁缓存的会话 doc。** 否决：`sessions` 没有引用计数，销毁其他持有方已经接管的
  doc 会破坏那个持有方（见 `apps/cli/src/lib/loro/AGENTS.md`）。
- **保留原恢复逻辑，只加重连退避。** 这种退避已经存在（`tests/reconnect-storm-repro.test.ts`）。
  它能限制重连频率，但整个故障期间仍把当前 Machine 标为离线、跳过云端副作用。

## 权衡

- 闲置 5 分钟后，第一次 catalog 读取会重新返回 `catalog_syncing`，直到新 reader 达到 baseline。
- 冷副本可能要等后续扫描选中它或直接读取才刷新。每次请求重新检查实时状态和权限。
  列表限额只约束主动刷新，显式读取和活跃会话可能使房间总数超过八个。
- 失败的单个 room 仍显示为 `rooms-degraded`，释放后可以重试。
- 为什么某些 room 从另一台机器始终完不成首次同步（服务端、代理或 room 数据），本次不处理。

## 验证

- `apps/cli/src/lib/loro/connection-recovery.test.ts` 覆盖 meta room joined 时某个 doc room
  失败的情况：约 1 s 后只清扫该 room 并逐步退避，云端副作用和 meta 等待照常可用；也覆盖没有
  meta room 时 transport disconnected 的情况。
- `apps/cli/tests/reconnect-storm-repro.test.ts` 场景 A 和 D：meta room joined 时聚合状态反复
  抖动，fan-out 和重扫均为零。场景 B：真实断网仍按退避重试。
- `apps/cli/src/lib/loro/workspace-catalog-sync.test.ts` 覆盖其他 Machine 的 catalog 始终不同步
  的情况：闲置窗口后释放，读取会延长租约，没有读取时不重新 join，之后可以再次 join。
- `apps/cli/src/mcp/daemon-session-tools.test.ts` 覆盖其他 Machine 的会话：status 会保留 room
  直到首次同步后释放；首次同步卡住时 history 用本地副本作答，该 room 保留期间不再重复等待，并在上限时
  释放；之后的读取会重新 join；临时 wrapper 清理失败时保留已完成的读取结果；当前 Machine 正式接管该 doc
  时会释放保留的 room；单个会话读不出来时，list 和 status 的其他条目不受影响，下一次调用即可恢复。
  同时覆盖重叠扫描、满额时直接读取、迟到的加入请求与接管，以及另一条 SQLite 连接的写入。
- `apps/cli/src/session/roost-remote-read-sync.test.ts` 覆盖预热准入、闲置过期和已打开的部分副本上的非阻塞分页。
- 测试控制了网络边界。真实 Streams 性能和两台物理机器之间的端到端恢复仍待验证。
