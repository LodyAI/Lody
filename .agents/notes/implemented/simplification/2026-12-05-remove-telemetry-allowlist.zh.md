# 移除产品遥测白名单

Status: implemented
Translation: current

[English](2026-12-05-remove-telemetry-allowlist.md)

## 摘要

自 [PR #3354](https://github.com/LodyAI/Lody/pull/3354) 起，所有 PostHog 上报只放行 29 个登记过的事件名，每个事件也只放行少量固定的枚举或布尔属性。代码里埋的大部分事件因此从未到达：CLI 的 `session/init_completed`、`session/turn_completed` 等会话生命周期事件、onboarding 和 referral 事件，以及已登记事件上的 `submit_route`、`session_id` 等字段。产品负责人在 2026-12-05 决定同时移除事件名白名单和属性白名单，应用事件现在带着调用方传入的属性上报。共享的属性黑名单、`$` SDK 字段限制、固定的异常分类、关闭的录屏/自动采集/页面浏览采集、使用数据开关和本地构建的强制关闭都保留。代价是隐私改由调用方负责：敏感值如果放在黑名单没有列出的键下，就会被上传。

## 决定

- 所有端都不再有事件名白名单。浏览器上传投影（`packages/components/src/lib/posthog-privacy.ts`）仍丢弃除 `$identify`、`$exception` 外的 SDK 保留 `$` 事件；CLI（`apps/cli/src/lib/analytics/posthog.ts`）只发送自己的事件。
- 不再有按事件的属性白名单。非 `$` 属性按原样上传，包括不透明的工作区、会话和机器 ID，模型和模式选择，自定义 `agent_type` 值和嵌套对象。
- `POSTHOG_PROPERTY_DENYLIST` 移到 `@lody/shared/analytics`，浏览器采集函数、浏览器上传投影和 CLI 共用一份。它按顶层键名精确匹配，去掉凭据、URL、路径、名称、分支和仓库名以及错误文本。
- `$` 字段仍只保留接收所需信息和粗粒度平台/系统/SDK 元数据；`$exception` 仍只带固定的脱敏分类（除 `user_id` 外不带应用属性）。
- 以前靠白名单清洗的调用点不再发送现在会泄露的值：打开 IDE 和打开文件管理器失败时的启动器与系统原始错误文本改放在 `error_message` 下（会被移除）；查看器标签事件不再发送 `viewer_tab_id`（它可能是工作区文件路径）；托管运行时安装失败不再发送运行时主机名。
- 公开隐私政策和 CLI 参考文档的所有语言都已改为描述新的收集范围。

## 备选方案

- 只移除事件名白名单，保留按事件的属性投影。这样能保住公开的“最小化计数”承诺，但路由、耗时、ID、原因等大部分诊断价值仍会被丢掉。负责人选择全部移除。
- 连 `$` SDK 字段限制也移除。这会上传 SDK 自动附加的 URL、页面标题、元素文本和屏幕指纹；负责人保留了这层限制。

## 影响

- 新增事件或属性不再需要改共享分析代码。调用方如果把用户输入的文本、路径、主机名或原始错误放在黑名单以外的键下，就会泄露；黑名单是唯一的结构性防线。
- 以前被丢弃的事件从这次发布开始才有数据，跨这个发布边界的趋势对比没有意义。
- 旧版客户端在升级前仍按白名单上报。

## 验证

- `packages/components/tests/posthog-provider.test.ts` 固定浏览器上传投影：未知的应用事件和属性放行，`$snapshot`/`$autocapture`/`$pageview` 和多余的 `$` 字段丢弃，黑名单键被去掉。
- `packages/components/tests/posthog-analytics.test.ts` 固定采集时的黑名单。
- `apps/cli/tests/instrument.test.ts` 固定 CLI 批次：属性上传，黑名单和 `$` 键被去掉，SDK 归属字段不能被覆盖。
- `pnpm --filter @lody/components test:posthog-browser` 在 Chromium/WebKit 中用真实 SDK 验证；它的反向对照仍会失败。
- 未验证：没有观察生产环境的接收结果。
