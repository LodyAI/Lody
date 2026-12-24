# Grok 与 DSH 用量计量

Status: implemented
Translation: current

[English](2026-09-12-grok-token-accounting.md)

PR：[#662](https://github.com/LodyAI/Lody/pull/662)

## 摘要

Core 用量更新携带分模型累计快照，以及已包含于累计值的可选 delta。Grok 按 prompt
提供用量，因此由其 adapter 累加；DSH 累加请求用量，并按 DeepSeek 官方标价估算。
逐 prompt 排队投递不能修复这一语义错配，因此被否决。后来，
[用量计量 scope](2026-09-25-usage-accounting-scopes.zh.md)解决了重启连续性，
[逐轮原生快照](2026-09-15-codex-per-model-attribution.zh.md)取代了本 Note 的 Codex 设计。
未上报的后台用量仍不在覆盖范围。

## 对最初调查的更正

旧合成复现正确展示了客户端快照覆盖和失败丢失，但错误地将逐 prompt 有序投递
视为足够的计量修复。即便全部送达，累计型消费端仍需要 adapter 统一口径。

Claude 顶层本轮 usage 与累计 modelUsage 有意使用不同范围，仅凭这一点不能认定
缺陷。

## 契约与实现

Core 提供可选 delta { usage, modelUsage }，累计 modelUsage 已包含该贡献。
消费端合并快照而非累加通知。共享的 `SessionUsageAccumulator`
（`packages/acp-extension-core/src/usage.ts`）保留操作 ID/计数，单调补全迟到修正，
保留未知费用；重放和调用方修改不能增加总量。不保存 transcript 或用户内容。

Grok 两个完成通道共用原生 prompt ID。累加器接受迟到的分模型补全，跳过 replay，
顶层保留本 prompt 快照。缺少 ID 或模型归属时不猜测。保留缓存/推理从包含式到
独立桶的转换，以及 ticks / 10^10。
已检查的官方 [Grok ledger](https://github.com/xai-org/grok-build/blob/37949780c144e37df692e3d669051a21fec24f20/crates/codegen/xai-chat-state/src/usage.rs)
支持整 prompt 合计，但与固定 runtime 的精确源码映射仍未证明。

已检查的 @deepseek-ai/dsh-session 和 dsh-llm-deepseek 0.1.1-rc.2 的包声明/实现
证实 assistant/message.data.usage 是逐请求统计，seq 是事件序号，time 是毫秒
时间戳，request/context 提供实际模型归属。DeepSeek 映射已减去输入缓存，但输出
仍包含 reasoning。Adapter 计数已提交消息而非原始 usage chunk，覆盖多个 LLM step。

2026-09-13 直接读取[官方价格](https://api-docs.deepseek.com/quick_start/pricing/)。
DSH 按请求完成时间和 UTC 工作日高峰规则逐请求估算，再累加 USD；未知/自定义
路由不虚构费用。不同于 flush 时重算整个会话，这不会因后续轮次跨价格边界而
改变早先请求的估价。

## Builtin 审计更正（2026-09-13）

本审计矩阵描述 e2b55096 基线，不是当前行为。

Adapter 测试本身不能证明端到端投递正确。在该基线上，CLI 只接受 managed runtime，
因此排除了 builtin `deepseek`。接收端现在接受所有 builtin 和自定义 Agent；不把 DSH
加入 managed 下载，也不为 local composition 启用云服务。

| Provider | 已检查的范围 / delta                                                       | 基线时的不一致                                                                    |
| -------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Grok     | 当前分支累计 prompt/model 贡献并返回 delta                                 | 新进程丢失基线，同 ID 恢复需要连续性；尚未证明源码与锁定 runtime 精确对应。       |
| DeepSeek | 当前分支累计已提交请求并返回 delta；新会话分配新 ID                        | 本次修复接收端过滤；未上报的内部请求仍不在覆盖范围。                              |
| Claude   | query 累计 model totals 包含子 agent；未返回 delta                         | resume 在同一 session ID 下新建 query；clear/reset 也会重置 SDK 计数。            |
| Kimi     | 锁定 f255222661c9 按 model/子 agent 累计 activation 以来用量；未返回 delta | resume 保留 session ID，但建立新统计基线；修改子模块不等于更新 managed artifact。 |
| Codex    | 锁定 0.153.4 返回 thread 累计值；无 modelUsage/delta                       | 包含式桶违反 Core；当前模型回填会错归旧用量；重置偏移不能跨成功 flush 保留。      |

锁定的 [Codex decoder](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/codex-api/src/sse/responses.rs)
中 input 包含 cache read/write，output 包含 reasoning。其合成例子 input=100、output=10，
其中 cached=40、cache-write=60、reasoning=5。执行基线 adapter 映射后独立桶求和为
155，而非 110，且漏了 cache creation。正确独立桶应为 0 input + 40 read + 60 write +
5 output + 5 reasoning。[原生协议](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/protocol/src/protocol.rs)
还会在填满 context window 时重置计数；`last` 不是 exactly-once delta。
Claude 的 [SDK 契约](https://code.claude.com/docs/en/agent-sdk/cost-tracking)
区分最新轮主 agent 用量与 query 累计 model totals，并说明重置行为。

使用实际提取的接收端/adapter 方法和本地检查的消费端 reducer 执行合成验证，未公开
私有源码：DeepSeek 原先被丢弃；模型 A=100 后模型 B=thread-total 200 得到 300；同一统计键下先 1000，再新统计生命周期
的 200 不产生增量。这是代码级复现，不是用户实测或鉴权 runtime 调用；重置 fixture 证明消费端行为，
不证明重置发生频率。

解析器对每个 provider 都保留可选 delta；持久化接口只接收快照。不能编造 delta 费用，
也不能默认把顶层 usage 当作完整 delta。每条通知随机生成身份、盲加可重放 delta 都不能
建立统计生命周期；上文链接的 scope 决策负责这一点。

## 当前各 provider 行为

- 投递边界（`apps/cli/src/lib/usage/usage-tracking-service.ts`）只投影 Token 和费用字段，
  因为持久化接口不接受顶层 webSearchRequests 和模型级 contextWindow。contextWindow 只留在
  顶层。按产品要求，两个层级均省略搜索次数。
- DSH 对注册的 `deepseek-official` route 估价；自定义 endpoint 不带 USD。
- Codex 将包含式 input/output 归一化，并保留 cache creation。归属和 scope 规则见上文链接的
  逐轮归因 Note。
- Claude 拆出可用 thinking，保留历史未知费率状态，并上报取消结果中已消耗的用量。SDK 未记录的
  thinking 明细无法恢复。
- Kimi 从上次成功发出的 activation 快照求 delta，串行发送，成功后才推进基线。
- CLI 保留未知费用和 provider 估价。缺少 cache-write 费率时省略估价，而不是套用 cache-read
  价格。Core 空聚合不带费用。

### 投递消融实验（2026-09-15）

使用隔离测试 harness 运行真实投递服务，仅替换传输。

| 消融项                                     | 可观测结果                            | 决定                                           |
| ------------------------------------------ | ------------------------------------- | ---------------------------------------------- |
| 移除内部重复快照拷贝及重复 staged 空值判断 | 无失败                                | 保留删除：入口取得数据副本，合并函数返回新对象 |
| 将最多一项的投递数组改为单个可空 payload   | 无失败                                | 保留：新快照仍独立合并暂存                     |
| 移除入口拷贝                               | 1 项失败：调用方将待发送 200 改为 999 | 恢复                                           |
| 移除共享 in-flight 投递保护                | 1 项失败：发送序列变为 100、100、200  | 恢复                                           |

合成测试仅证明覆盖行为，不代表生产端到端验证。

## 取舍与限制

- 否决：向累计消费端排队发送本轮增量，仍会偏低。
- 否决：在 Lody 内按 provider 累加，原生语义应由 adapter 负责。
- 保留：进程内确认后移除和失败重试。
- 采用：共享累加器与增补式可选 delta，兼容旧消息；活跃期保留计量 ID，
  但不是持久化账本。
- DSH 仅覆盖 ACP 所属 session 上报的事件，不虚构未上报内部/子 agent 请求。
  跨价格边界的请求按完成时间估价，不是账单。
- 不修复历史偏低数据。

## 验证

Core 计量测试、Grok proxy 测试、DSH ACP 边界/计量测试，以及 CLI 投递和解析测试均使用合成
fixture 与注入事件时间/信号。未使用认证 runtime 请求或真实用户样本。

[当前投递 Spec](../../../../specs/usage-delivery.zh.md)
