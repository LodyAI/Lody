# 自动化终态失败是被投递的结果

Date: 2026-12-11
Status: implemented
Translation: current

[English](2026-12-11-automation-failure-delivery.md)

## 摘要

检查终态失败的条件等待此前无声终结：冻结的错误只存在于机器本地的账本里，
写出这段程序的 agent 永远不会知道，用户看到的也是一条没有自救路径的死路。
在一次事故中，某 agent 注册的 6 条等待把 `ctx.exec` 输入写成了
`child_process.execFile` 的形状而非文档约定的 `{command, args?, cwd?}` 对象；
每次检查抛出同一个校验错误，五次重试后逐条死亡，没有任何机制告诉任何人原因。
现在终态失败是一种结果：引擎通过与正常完成相同的原子管线发布一条
`automation.condition.failed` 事件，排队一条携带冻结错误的续航，受同样的因果
预算、准入复查与槽位取代约束。形状违反冻结 `ctx` 签名的输入在第一次检查即失败，
不再烧掉为瞬时错误保留的五次重试。[会话自动化事件 Spec](../../../../specs/session-automation-events.zh.md)
记录意图；本笔记保留其背后的取舍与被否方案。

## 决策

失败的等待在注册会话中恰好排队一条失败续航。续航输入携带 provenance 事实与冻结的
错误作为参考数据；它不指挥 agent 的工作。失败血缘属于槽位，因此修正后的重注册会
取代它并撤回尚未开始的失败唤醒——新等待自己的结果即取代了旧失败。失败续航与任何
续航一样消耗一跳因果预算，持续失败的修复循环会在共享深度上限内终结。被冻结 `ctx`
形状拒绝的输入——未知 read 资源、位置参数或 shell 字符串形式的 `ctx.exec` 输入——
在解释器边界标记为 `AUTOMATION_CHECK_INPUT_INVALID`，第一次检查即失败：重试不可能
修复冻结的形状，错误计数继续只为瞬时观察保留。

## 被否方案

- **无声失败（现状）：** 被否。唯一见证是面向用户的注释卡，唯一诊断路径是手工翻
  账本 SQLite——事故报告者正是这样做的。
- **一切错误首次即失败：** 被否。观察经过本地网络与宿主机进程表，瞬时失败真实存在；
  第一次瞬时抖动就唤醒 agent 会用无信息量的回合换一次抖动。五次错误预算继续为真正的
  瞬时错误保留。
- **指导型唤醒文本**（告诉 agent 去重注册）：被否。产品投递给 agent 的文本只携带
  agent 无法自行发现的事实；绝不追加用户未要求的工作流步骤。修复还是放弃等待由 agent
  自行判断。
- **唤醒新会话而非注册会话：** 被否。写错程序的作者才是握有修复所需上下文的唯一
  行动者，而自动化续航本来就处处绑定注册会话。

## 后果

失败的等待每次失败消耗一个 agent 回合，此前代价为零——这是自愈能力的代价，因果
上限约束其重复次数。`lody_automation` 的 MCP 描述与 `program` 字段 schema 描述现在
写明了精确的 `ctx.exec({command, args})` 对象形状并拒绝位置参数/shell 字符串，因为
事故表明模型拿不到正确签名时会连错四次以上。`lastError` 进入续航注释卡的 popover
与远程控制 schema，面向用户的失败卡也不再是死路。

## 证据与验证

- 实现：失败提交管线在 `apps/cli/src/automations/storage/ledger.ts`，终态路由与
  fail-fast 在 `apps/cli/src/automations/runtime/engine.ts` 与 `programs/codemode.ts`，
  失败提示组装在 `actions/session-actions-legacy.ts`。
- 合成覆盖：五次错误终态失败恰好接受一条携带冻结错误的 `automation.condition.failed`
  收据；位置参数形式的 `ctx.exec` 输入在第一次检查即以 `AUTOMATION_CHECK_INPUT_INVALID`
  失败（`automations.test.ts`）。
- 当时的限制：未做修复循环的活体 agent 复现；失败唤醒的取代行为由共享取代契约
  覆盖，没有专门测试。

## 补记（2026-12-18）：准入拒绝了它本应投递的失败唤醒

第一次真实的终态失败证明上述投递从未启动：`automation.wait.ready` 只接纳
`matched` 状态的等待，而失败续航的等待处于 `failed` 状态，于是被当作 `wait_revoked`
拒绝，在 `blocked` 重试中空转，直到被手动取消。当时的合成覆盖止步于收据被接受，
从未跑过真实的准入条件。现在该条件在同一收据身份下接纳 `failed` 等待，取代与
外来收据仍然撤销准入，准入路径已有直接覆盖（`automations.test.ts`）。同一事故还
暴露了面向用户的一半：`cancelWait` 对 `failed` 等待直接提前返回，结果卡片永远无法
消除，且活动等待清单无论续航状态如何都永久保留失败等待。现在取消会把 matched/failed
等待退到 `cancelled`——续航由运行时属主的 fencing 路径负责——已终结的等待在续航
结算后离开清单。