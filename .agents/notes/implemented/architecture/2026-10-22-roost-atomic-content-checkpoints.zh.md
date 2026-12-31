# Roost 正文的原子检查点

Status: implemented
Translation: current

[English](2026-10-22-roost-atomic-content-checkpoints.md)

## 摘要

普通追加原来有四次 SQLite 事务：正文/收据、绑定进度、发布进度、goal 投影。
Native 条件派生索引组把它们合并提交，但只在 SDK 证明这是已结清的已发布正文编辑、
Native 证明实际事件区间完全属于本批时才合并。其余情况保留完整追赶和原 goal 持久化。
在所测负载中追加 p95 分别降低 49% 和 22%，长会话仍未超过 Loro。

## 决策

SDK 拥有私有检查点格式、绑定/成员验证与等待发布依赖。Lody 提供普通收据及
单独暂存的 goal 投影，暂存不能修改当前内存状态。仅确认精确区间的
`derivedIndexesApplied` 结果后，才能跳过后续 goal 单独事务；
metadataAttached 不是这个证明。发布仍验证全部实际事件，遇远端或不确定工作重载。
未知 goal、非正文命令、封口、等待依赖及远端事件保持原恢复路径。

owner 明确要求匹配的 Native 能力，不增加旧存储读取/迁移、不削弱同步/签名、不裁剪
收据、不推迟持久化。生命周期边界不变，这项小范围纯计算/Native 边界修改不需要
Effect 迁移。

[发布头](2026-10-23-roost-native-publication-boundary.zh.md)后来也加入同一事务。

goal 暂存和实际更新共用纯 reducer；单独克隆 goal 快照并绑定提交前 host，
不能用不同 generation 上恰好相同的数字游标跳过持久化。SDK 也在首次 await
前拥有操作/options 的字节。未知/远端工作没有被视为成功。

100 次小追加产生 100 次 Native writeBatch（此前为 200 次 writeBatch + 200
次索引 compare/write），索引读取 2200→1300、事件读取 800→500。全部 100
组都带 SDK 进度及应用 goal。独立 Loro 控制文档的持久化没有变化。请求追踪
不是速度对照。


## 实测

配套 API：[Roost #25](https://github.com/loro-dev/roost/pull/25)。Linux，10 组写入/重开/分页，
Roost 每变体两次，顺序 before/after/after/before；每个场景各有一次 Loro 参考。双方
WAL/FULL、每次操作等待持久化。完整业务内容摘要与 Loro 相同，重开摘要与写入相同。

| 场景 | 优化前追加 p95 | 优化后追加 p95 | 持久化 Loro p95 |
| --- | ---: | ---: | ---: |
| 100 轮 / 200 消息 / 2000 × 256B；assistant 各含 16 KiB 工具结果 | 25.70 ms | 13.16 ms | 4.00 ms |
| 单回复 1000 × 1 KiB + 16 KiB 工具结果 | 33.09 ms | 25.88 ms | 13.55 ms |

追加总时间分别为 35.43→19.41 秒 / Loro 5.08 秒，及 23.89→16.94 秒 /
Loro 8.45 秒；追加 CPU 分别为 17.03→12.97 秒、17.65→15.04 秒。p95 降低
49% / 22%，尚未达到长会话超过 Loro 的目标。多消息新消息创建 p95 为
109.45→105.04 ms，Loro 4.63 ms；总分页 0.621→0.541 秒，Loro 0.049 秒。
合计 SQLite 字节和整个进程 RSS 未下降。不能据此宣称网络往返加速或 Roost
独占内存变化。

原子优化后新增主线程 V8 诊断：相同合成单回复 1000 × 1 KiB，关闭交错消费者
readChanges，保留完整正文/重试校验。它是本地 Mac 诊断，不是 Linux 对照。
采样区间 3.69 秒，1000 次追加。按互不重叠的 self 样本（非含子栈相加），
roost-content-patches.ts 13.72%、roost-node-session.ts 10.28%、GC 7.25%、
Node js_transferable 3.51%、idle 26.30%。最大的具名应用函数包括
stageRoostTextAppends 和 diff walk，证实增长正文的暂存/差异遍历/复制仍有成本；
不能把剩余全部差距或独立的新消息/分页成本归给它们。


## 验证

`apps/cli/tests/` 下的 `roost-history-local-writes.test.ts`、`roost-history-local-owner.test.ts` 和
`roost-session-backend-contract*.test.ts` 使用真实 Native SQLite。覆盖：正文/收据/active goal 提交后
丢回复，重试或重开都不重复追加，且仍禁止删除 active goal；以及原子组提交后 peer 修改较早的 goal，
发布会重载并保留 peer 的 goal。

消费端：[Lody #1811](https://github.com/LodyAI/Lody/pull/1811)。未测量网络行为和 Roost 独占内存。
