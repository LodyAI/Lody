# 停止耗尽后的认证恢复

Status: implemented
Translation: current

[English](2026-10-10-bounded-auth-recovery.md)

## 摘要

认证恢复原先只限制间隔、不限制次数，session 与 Convex 身份不一致时会无限加载。
恢复控制器最多尝试六次，每次最多等待 15 秒。即使浏览器报告在线，Convex 连接
断开时也会暂停新尝试。页面保持挂载，耗尽后仍能主动重试或重新登录。
同一 session 只有持续认证成功才能自动恢复次数。

## 决策与依据

[恢复控制器](../../../../packages/components/src/lib/auth-recovery-supervisor.ts)负责调度、
超时处理和 session 隔离。代理失效时，`navigator.onLine` 可能一直为真，单靠这个
信号会在网络恢复前用光六次机会。Convex 会自行重连。连接断开期间，控制器暂停
新尝试，取消连续健康计时。重连后，页面可见且浏览器在线时使用剩余次数。
重连本身不能确认身份，也不增加次数。加载和前后台切换同样保留已用次数。
超时的 session 请求可能仍在底层 SDK 中完成，但其晚返回不能通过本控制器重新启动
Convex 认证。期限也覆盖 Convex 没有发出加载状态变化的情况。
新 session 先退役旧请求，再使用新预算。

没有采用立即退出，因为认证状态不一致不能证明底层 session 已无效；没有保留
无限退避，因为它缺少稳定错误状态和用户恢复入口。[侧栏入口](../feature/2026-10-25-nonblocking-auth-recovery.zh.md)保留路由挂载状态，
重新登录复用现有退出动作。[行为约定](../../../../specs/auth-recovery.zh.md)仍为草案。
此修复补充了[遥测过滤](2026-10-09-posthog-auth-error-filter.zh.md)，后者不控制恢复流程。

## 验证

[组件测试](../../../../packages/components/tests/authenticated-convex-provider.test.tsx)
覆盖浏览器始终在线时的长时间断线、反复断线、挂起请求、晚返回、session 更换、
短暂认证成功、耗尽和主动重试。测试模拟 SDK 事件，未覆盖真实凭据到期。

## 消融依据

[PR #1382](https://github.com/LodyAI/Lody/pull/1382) 中，移除缓存的 pending Promise
和第二处进行中检查后，36 项认证/session/query 测试仍通过。调度 effect 是唯一
调用方，已经检查进行中的尝试，因此删除这份重复状态。反向对照中，移除最后一个
非空 session 的保留逻辑，会使临时 session 消失时的预算测试失败；移除 generation
隔离，会使 session 更换测试失败。这两项保护保留。各变体均从恢复后的基线独立测试。
