# Session Inbox 的状态机与故障隔离

Session Inbox 的模型覆盖多端投递、输入接纳和提交、结果续跑、回复等待，以及索引不可用时的停止和收尾。验证映射记录产品提交与源码哈希。

## 为什么选这个系统

历史统计基准为 `886ad65f0c80635063eade5add93171440af8647`。统计窗口是北京时间 **2026-08-09 至 2026-11-09**，按提交者时间筛选可达的第一父提交。只统计第一方生产源码，排除测试、故事、生成文件、vendor 和独立 ACP adapter。每次提交在每个模块中只计一次；修复采用 `fix:` / `fix(scope):` 标题识别，改动行数采用新增加删除。标题和代码量都是选择信号，不是缺陷概率。

| 模块或核心文件 | 改动提交 | fix 提交 | 新增＋删除行数 |
| --- | ---: | ---: | ---: |
| CLI Session 模块 | 210 | 139 | 51,953 |
| Session 执行核心 `session-execution-service.ts` | 111 | 68 | 10,955 |
| 消息处理入口 `message-handler.ts` | 148 | 81 | 10,218 |
| Inbox 所在 orchestration 模块 | 45 | 23 | 11,762 |
| 对照：CLI Agent 模块 | 104 | 64 | 12,799 |
| 对照：CLI Loro 模块 | 93 | 49 | 12,980 |

UI 目录也有更多修复，不能因为目录大就称其最易错。这里优先选择反复修复 **输入保留、重复消费、Stop、取消后释放、未知结果恢复和执行卡住** 的执行系统：它的错误能造成重复执行、输入丢失，或者让其他会话不能继续。选定的是本次最值得深入的高风险系统，不是统计上已证明缺陷率最高的模块。

[统计脚本](../verification/state-machines/history.py) 按上述基准生成候选排名与代表性公开修复提交，输出到仓库外。原始统计使用的浅检出从 8 月 7 日开始，覆盖该时间窗口，未包含所有远程分支。重新统计：

```sh
python3 .agents/verification/state-machines/history.py --revision 886ad65f0c80635063eade5add93171440af8647 --out /tmp/lody-session-selection.json
```

## 状态分别由谁持有

| 状态 | 所有者 | 边界 |
| --- | --- | --- |
| 待执行输入、固定批次、消费与 Stop | 执行主机的 SQLite | 已准备不等于已提交；结果未知不能重放 |
| 已绑定回复的终态与待补写记录 | 执行主机 SQLite 的 `inbox_turn_history` | 首次确定的结果保留到精确补写完成，旧结果不能清掉新一轮的处理标记 |
| 未确认的 pause/release/settle 写入 | 原有 Effect scope 的 Map | 失败记录保留，独立记录继续尝试；显式恢复返回合并 Cause |
| 调度唤醒与启动任务 | 合并唤醒 Queue、`running` Set | 扫描错误不能终止扫描器；启动异常必须释放其存活标记 |
| 投递失败确认 | 主机串行 watcher 写入的每输入 ID 映射 | 新消息或下一次超时不能擦掉旧失败，生产者不清理恢复确认 |
| 回复写入等待 | 每个输入自己的 TurnHistoryGate | waiting/opening/open 分开；原始期限覆盖回调，结束立即放行 |

Inbox 不在每个客户端各执行一份。其他设备通过正文同步、用户凭据、激活元数据和可选 RPC 影响执行主机；模型把不同文档/通道的到达拆开，而不是任意打乱一个 CRDT import 的因果顺序。[Spec](../../specs/session-orchestration.md#idempotent-message-consumption) 定义意图，[Session 规则](../../apps/cli/src/session/AGENTS.md) 和 [Inbox 规则](../../apps/cli/src/orchestration/AGENTS.md) 定义边界。

## 故障如何被限制在自身

[调度服务](../../apps/cli/src/orchestration/inbox/service.ts) 逐条尝试所有独立的重试记录，成功才删除对应记录，最后向显式恢复调用者返回合并后的错误。后台扫描报告这个错误后继续读待执行输入；准备一个批次失败也只跳过该项。共享写锁的 `BUSY` 例外：同连接的其他写入也依赖该锁，本轮立即停止写入并保留记录；scope 内的单个重试从 250ms 退避到最多两秒，期间合并扫描唤醒。显式输入不等待这个标记；解锁后可直接提交，原队列自动重试。关闭 scope 会取消计时，成功扫描后重置延迟。单行错误与 `SQLITE_FULL` 仍继续独立工作，单次 SQL 原有的五秒同步等待没有移除。[共享写锁状态图](../skills/verify-session-execution/busy-chart.mmd) 展示退避、解锁和新输入的关系。诊断、launch 或存储适配器在返回 Effect 前同步抛错，同样被相应边界接住。中断仍结束 scope 中的任务，没有新增持久阻塞状态或运行时所有者。

[调度状态图](../skills/verify-session-execution/chart.mmd) 由 pstack 生成。展示配置固定 B 在 A 释放执行权后到达；完整检查不采用这个到达顺序限制。展示视图合并执行阶段内的重复扫描步骤，完整诊断仍保留全部变量。

[投递失败确认](../notes/implemented/bug-fix/2026-11-10-missing-history-acknowledgements.md) 使用 `missingHistoryUserMsgIds`，同时读取旧标量。只有同一会话串行的主机 watcher 增加记录，生产者只发布新激活，不再清除旧失败。正文/RPC 选择、待执行判断、持久接纳、Roost 激活和界面使用同一个精确 ID 判断。两次失败后，迟到的旧消息仍被排除，新 ID 仍可使用。旧超时也不能误判恢复期间刚到的新激活。

[回复等待器](../../apps/cli/src/session/turn-history-gate.ts) 在写入前回调等待期间保留原始截止时间。到期立即放行等待者，但让存活中的回调继续补齐作者和模型。只有结束这一轮时才给回调发送取消信号，即使超时已放行也要取消。[MessageHandler](../../apps/cli/src/lib/message-handler.ts) 在异步读取后、实际写入前检查该信号，防止迟到回调重新打开已结束的回复条目。finalization 在写入结束标记之前就取消本次捕获的 gate，不等到清理轮次状态，避免结束后的迟到回调重新打开条目。已经发出的写入不被当作已取消；结果继续被观察。[回复状态图](../skills/verify-session-execution/gate-chart.mmd) 由 pstack 生成。

[Roost 索引故障下的收尾](../notes/implemented/architecture/2026-12-30-roost-turn-control-isolation.zh.md)分两步验证。交接时，Inbox 在一次事务内记录前一条回复的后继并绑定新回复。切换可见目标前接受的 Stop 仍然发给同一次执行，切换后才到的旧请求不能影响下一轮。收尾时，Stop 和 Agent 回调都可以先到。如果 Stop 先到，Inbox 会在同一笔事务里暂停队列并把结果记为取消，随后通知正在执行的句柄。已经确认的结果会保留。最终回复只有在本轮 ACP 更新全部写入后才能确认成功，结束标记可以稍后补写。执行端按 ID 补写历史，清理匹配的处理标记并设置空闲。晚到的终态只能修正仍归本轮的失败标记。模型允许一次写入失败，不要求可选索引恢复，也不要求 Agent 最终返回。进展依赖本地控制库可用、收到取消信号后能限时释放、同代原始记录存在且最终可写。

## 如何验证

[覆盖映射](../skills/verify-session-execution/coverage.json) 与 [证明义务](../skills/verify-session-execution/requirements.md) 定义检查范围、源码哈希和假设；仓库不保存运行结果快照。

- 调度模型检查 Stop、固定批次、消费顺序、未知不重放和持久局部故障下的健康会话进展。
- 投递模型拆分两客户端的正文、RPC、凭据与激活到达，检查失败身份不复活，以及另一输入在永久分区下的进展。
- 回复模型检查回调不返回时的限时放行、存活回调补齐元数据、结束后取消迟到写入；进展不假定用户最终按 Stop。
- 真实 Effect/SQLite 回放包含局部写入失败、336 种 Stop/新输入/安全 epoch 交错、取消与投递选择。助手条目回放执行完整 MessageHandler 方法，检查超时后的作者、模型、关联输入和时间戳，以及结束后不重新打开条目。
- [交接模型](../skills/verify-session-execution/TurnHandoff.tla)检查 A→B→C、延迟 Stop、交接期间的中断、后续独立执行 D 和委派结果。源码回放覆盖 C 公开前后停止、中断期间切换可见目标，以及无需额外 Stop 的两种重启时机。[独立的 Lean 证明](../skills/verify-session-execution/TurnHandoff.lean)在输入和回复 ID 唯一、交接原子的前提下，对任意有限次交接证明所有者稳定、后继唯一、旧目标隔离和稳定链可遍历到尾部。
- [收尾模型](../skills/verify-session-execution/TurnSettlement.tla)检查首次决定、原始终态、新一轮处理权、失败指针、Steer 投影、通知和补写确认。108 组源码回放中，18 组只做恢复，90 组还先执行实时收尾，覆盖输入处理中和四种已有终态。每组都让重写锁暂时被占用，首次补写失败后重开 SQLite，等回复到达再确认，核对最终结果、会话指针和旧输入不会再次执行。回放使用模拟历史端口，[原生回归测试](../../apps/cli/tests/roost-session-backend-contract-queries-part-2.test.ts)在八个写入边界重开 SQLite 和 Roost，恢复元数据快照，在两套索引重建仍然阻塞时检查结果。
- [中断恢复模型](../skills/verify-session-execution/TurnRecovery.tla)把续跑计划、正文写入、原输入和回复的收尾、Inbox 接收和实际提交分开。普通对话在保存续跑正文前保留处理标记。恢复期间允许再中断一次，后继正文可以迟到或始终缺失。匹配的 Stop 标记先于数据库暂停到达时，已保存的续跑也要等待。新请求在实际提交前仍能阻止续跑。
- ACP 在助手条目尚不存在时可以创建回复。Lean 证明同一轮的写入、重试和退出保留已确认输出及其输入 ID。原生用例经过浏览器投递函数或 v2 适配器，重开 SQLite 和 Roost，检查真实发出的请求和协调器按输入 ID 取回的结果。旧记录只允许补齐本机同代绑定缺失的关联。
- 负对照故意让取消或补写等待索引，覆盖已确定的结果，清掉新一轮处理标记，或恢复扫描阻塞、丢恢复记录、越过启动检查、失败身份复活、等待死锁、迟到写入或超时误取消；校验器必须抓住这些错误。

```sh
python3 .agents/verification/state-machines/check.py --native --out /tmp/lody-session-check-new
```

`--native` 要求已安装工作区依赖。便携环境可省略这个参数，缺少 Vitest 时原生检查会明确标记为 `NOT RUN`。新机器加 `--prepare-tools`，依赖安装与原始日志也保存在仓库外。锁文件固定传递依赖及完整性值，支持可复现的 `npm ci`。输出目录必须新建且位于仓库外，包含 `summary.json` 和逐项日志；PASS、FAIL、BLOCKED 分开记录。退出 0 表示本次所请求检查通过，1 表示当前性质失败，2 表示工具或映射无法完成。`expanded.py --source-only` 和 `--safety-only` 不能替代默认完整检查。

状态图保留 Mermaid 源文件及生成视图；pstack 原始报告写入外部目录。图会合并同类状态，不代表缩小证明边界。

## 证明与验收边界

这是同一系统的有限模型切片和真实代码边界回放，没有证明它们与整个生产实现完全对应，也没有证明无限设备/无限消息的所有时序。时间性质使用明确的弱公平假设；永久断网不能保证远程执行，整个数据库不可写时也不能安全授权未记录的输入。原始错误、待恢复记录和未知结果不能被删除来换取可用性。

回放没有运行实际多端 Loro/Roost 同步、签名/设备撤销、主机租约生产者、真实 Provider、完整 UI 或原生设备。迟到回复检查编译完整真实写入方法，但使用合成的 SQLite history 端口和诊断 span，不是 HistoryWriter 的完整验收。完整 workspace 检查与设备验收需要分别执行，边界回放不能替代它们。

## 技能来源

沿用 pstack 固定版本 `6b0300214a09fd6029cfb7077043125758cd1fd2` 的 [create-formal-verification-skill](https://github.com/cursor/plugins/blob/6b0300214a09fd6029cfb7077043125758cd1fd2/pstack/skills/create-formal-verification-skill/SKILL.md)、[maintain-formal-verification-skill](https://github.com/cursor/plugins/blob/6b0300214a09fd6029cfb7077043125758cd1fd2/pstack/skills/maintain-formal-verification-skill/SKILL.md) 与 [statechart](https://github.com/cursor/plugins/blob/6b0300214a09fd6029cfb7077043125758cd1fd2/pstack/skills/statechart/SKILL.md)。只保留 [verify-session-execution](../skills/verify-session-execution/SKILL.md) 这一套系统技能。检查通过不表示已完成产品发布或设备验收。
