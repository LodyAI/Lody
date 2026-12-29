# Provider 额度概览

Status: draft
Translation: current

[English](provider-quota-overview.md)

浏览已配置 Provider 的人需要识别 Provider，并直接通过上游权威限额窗口判断订阅剩余额度。

## 行结构

Provider 行展示身份和模型／使用情况元信息、有上报时显示的只读剩余额度，以及常驻且标明 Provider 名称的管理菜单。所有已报告窗口保留名称和百分比。额度独占一行置于身份下方，不挤压名称；额外窗口自动换行，不通过数量标记或中间详情 popover 隐藏数据。

额度组明确将百分比标注为剩余额度。刷新模型／模式和删除归入 Provider 菜单；删除保留确认步骤。点击身份区域仍能进入 Provider 配置。悬停不得移动或遮挡控件，也不为隐藏操作预留空槽位。用量未知时不伪造额度。

## 证据

- [Provider 行](../packages/components/src/components/settings/provider-row.tsx)
- [只读额度概览](../packages/components/src/components/settings/provider-usage-summary.tsx)
- [浏览器行为](../packages/components/tests/e2e/desktop-settings-layout.spec.ts)
- [Provider 测试](../packages/components/tests/provider-row-reauthentication.test.tsx)

## 能力门控刷新

订阅额度要求 Provider 声明 Core `rateLimits` 能力；主动刷新额外要求 `query: true`，并保留 builtin 账户模式适用性检查。打开 composer、Agent 设置或 usage popover 时，通过既有 Machine RPC 路由重新获取，期间继续展示缓存值。不支持的 Provider 不展示订阅额度；上下文占用保持独立的适用条件。失败或 v1 语义含糊的空结果保留原缓存。
