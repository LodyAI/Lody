# M5 实时契约修订

Status: implemented
Translation: current

[English](2026-10-26-e2ee-realtime-contract.md)

## 摘要

加密远程执行需要明确字节，并让实时和持久派发共用一个持久启动边界。加密 RPC 能用
iroh 时走 iroh，其次走 Streams RPC，加密 history/Meta 派发为最终回退；各路汇入同一个
实际启动 claim。持久请求过期与仅内存的执行新鲜度分开。Spec revision `e4351fda` 已批准，见
[PR #1894 批准记录](https://github.com/LodyAI/Lody/pull/1894)；RPC 完整帧上限与机器资源规范编码已于 2026-10-28 获 owner
批准。Presence 在 90 秒通道上使用最小明文，发布前经白名单过滤。RPC 帧使用开销 175 字节的
[内容帧 v1](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)。一秒启动目标尚未测量。

## 决定与替代方案

[所属草案](../../../../specs/e2ee-foundations.zh.md#实时-rpc-与-presencem5-评审草案)
保存唯一字节 profile。RPC 使用内容用途 8/9，实时重试原密文。2026-10-28
的 owner 决定选择 MVP 加密 Streams RPC 主路径与加密 history/Meta 持久派发最终
回退，两路汇入同一个实际启动 claim。Iroh 当时不在 MVP 中，2026-11-10 作为首选通道加入。
派发 ACK 是接收／progress，不是 agent 完成。保留 userTurnId 和既有 steer／fork
证据，不自动重启不确定操作。执行／请求／响应证据不自动回收；容量耗尽拒绝新工作，
不驱逐去重证据。

旧开发账本必须重建，没有旧机器记录 reader 或文档同步例外。签名
tag4 和机器 possession 绑定严格 UTF-8 machineId；凭证绑定（现为 v2，P-384）继续
绑定配对 session。不另造机器绑定证明或 capability code。`rotationRequired` 只
提示管理员，单独不阻断封装、发送或执行；当前授权和 epoch 钥检查保留。

执行新鲜度从机器自己经认证读取最新账本前开始，最多 15 分钟，只缓存于内存；重启
联网认证重查。journal 独立的持久工作区过期下限不能授予该新鲜度；其认证时间偏差
检查及保留证据的显式 reset 有独立契约。reset／刷新均不续请求期限，也不允许接管
不确定操作。

两个字节点已获 **owner 批准（2026-10-28）**：

1. 完整 RPC 内容帧最多 1,048,576 字节，包含开销。批准时的数字是 143 字节开销、正文最多
   1,048,433 字节；content v1 开销为 175 字节，因此正文现在最多 1,048,401 字节。取代此前仅明文 1 MiB 的解释；预留 presence codec 不作为 MVP 上限。
2. 将账本精确的 1..256 字节严格 UTF-8 machineId 编为规范无填充 base64url，使用
   `rpc:<encodedMachineId>`，不归一化、不容许替代写法。编码段最多 342 ASCII 字节，
   完整资源最多 346。拒绝非 ASCII 或超过 128 字节的原 ID 会排除合法账本机器；有损
   归一化可能合并不同身份。此 codec 由
   [`e2ee-resource.ts`](../../../../packages/loro-streams-rpc/src/e2ee-resource.ts) 实现。

2026-10-28 的 owner 决定选择加密工作区最小明文 presence：沿用 90 秒 TTL
通道，只发布 [Spec 白名单](../../../../specs/e2ee-foundations.zh.md#mvp-presence最小明文owner-已批准2026-10-28)
中的 ID、状态枚举和时间戳。进入任何 store／发布入口前重新构造白名单记录，去掉
status.detail 和全部自由文本、名称、路径、内容，包括嵌套字段；实现见
[最小明文 presence](2026-10-28-minimal-plaintext-presence.zh.md)。服务端可从连接、
流量和账号推断这些元数据，加密收益小、复杂度与可用性风险大。加密 presence 不在
MVP；用途 7 和已合入 #1990 的 presence 正文 codec 预留、不使用，64 KiB／60 秒
上限也不适用 MVP。这项明确的元数据选择不放宽 RPC／内容加密或授权。

iroh 层以登记在账本中的设备 Ed25519 传输公钥作为 EndpointId；设备签名改为 P-384 之前用的是
设备签名公钥。2026-11-10
owner 把 iroh 定为排在 Streams RPC 之前的首选通道；该通道、线上格式和可达性由
[iroh 传输决定](2026-11-10-e2ee-iroh-transport.zh.md)负责。2026-10-28 的 owner 决定记录域隔离审查未发现签名协议混淆；这不等于原生
密钥生命周期或安装平台验收通过。发送到实际启动目标为 ≤1 秒，不是 ACK 或业务完成；
不声称已测得，离线持久补同步不保证一秒交付。

## 源码审计与接线边界

每个模块只提供一部分能力，没有哪个能单独授权执行。

| 源码                                                                                             | 能力与限制                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/e2ee-core/src/internal/content/realtime.ts`                                            | presence、请求、响应和通知的专用 seal/open API，处理不透明字节，不授予资源／正文、新鲜度或执行权限。用途 7 预留，presence 不使用；`sealDocument` 保持仅文档。 |
| `packages/e2ee-core/src/internal/ledger/{records,machine-id,policy}.ts`                          | 签名的 machineId 与 possession 摘要，严格 UTF-8 1..256 字节，同成员原子替换及有效绑定索引。                                                                   |
| `packages/loro-streams-rpc/src/e2ee-wire.ts` 与 `e2ee-client.ts`                                 | [正文 codec](2026-10-28-e2ee-realtime-body-codecs.zh.md)、响应关联及发送方保留的原件。presence 正文 codec 预留、未使用。                                      |
| `apps/cli/src/lib/e2ee/execution-authorization.ts`                                               | 机器自己经认证读取最新账本，以及仅存内存的 15 分钟新鲜度。                                                                                                    |
| `apps/cli/src/lib/e2ee/realtime-rpc.ts` 与 `realtime-journal.ts`                                 | 接收器，以及原件、不可变首结果、单次 claim、响应原件、工作区时钟下限和跨 reset 退役 ID。journal 本身不提供认证或新鲜度。                                      |
| `apps/cli/src/lib/e2ee/agent-execution.ts` 与 `apps/cli/src/session/session-dispatch-watcher.ts` | RPC offer 与包含重启的 history 持久派发共用的[实际启动 claim](2026-10-28-encrypted-agent-execution-claim.zh.md)。                                             |

[PR #1990](https://github.com/LodyAI/Lody/pull/1990) 引入正文 codec 及其独立 Python 向量。
它们不认证调用方、不查当前时间、不分配持久序号。

相关公开决定：[机器绑定](2026-10-27-e2ee-machine-ledger-binding.zh.md)、
[实时原语](2026-10-26-e2ee-realtime-content-primitives.zh.md)、
[journal](2026-10-26-e2ee-realtime-journal.zh.md) 和
[journal 恢复](../bug-fix/2026-10-27-e2ee-realtime-journal-recovery.zh.md)。
共享 presence schema 仍允许普通工作区使用有界 status.detail；加密工作区使用最小 schema。

## 验证边界

[PR #1894](https://github.com/LodyAI/Lody/pull/1894) 记录：owner 授权总调度
（会话 `b12f1597`）于 2026-10-28 审核后批准 revision
`e4351fda5f0455b121b7e80db8ebc79752dee862`。Spec 批准不代表产品验收通过。
[接收器](../../../../apps/cli/src/lib/e2ee/realtime-rpc.test.ts)、
[journal](../../../../apps/cli/src/lib/e2ee/realtime-journal.test.ts) 和
[wire](../../../../packages/loro-streams-rpc/tests/e2ee-wire.test.ts) 测试固定上述行为；
它们不证明真实网关、安装平台或延迟目标。
