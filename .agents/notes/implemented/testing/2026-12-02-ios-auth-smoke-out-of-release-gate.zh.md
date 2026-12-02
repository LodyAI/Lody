# 需要登录的 iOS smoke 移出发布门禁

Status: implemented
Translation: current

[English](2026-12-02-ios-auth-smoke-out-of-release-gate.md) | 中文

## 摘要

需要登录的自托管 iOS smoke 在一台 3 核托管 Mac 上同时启动完整的本地自托管服务和 iOS 模拟器，再通过自签证书的 TLS 代理登录。两天内它让发布门禁失败的次数比其他任何任务都多，每次原因都不同，而且没有抓到其他门禁会漏掉的候选版本缺陷。现在 `release-e2e-gate.yml` 不再运行它；保留基于测试桩的 iOS 模拟器 smoke 和 Tonbo 自托管门禁。判断把它修稳需要几天且没把握，所以选择去掉而不是修。

## 问题

2026-11-30 到 2026-12-02 之间，需要登录的 iOS smoke 至少让 6 次门禁尝试失败：CocoaPods 下载错误、Preferences 写入绕过 `cfprefsd`、复用的模拟器带着旧信任库、加载慢的提示被当成致命错误、会话请求超时，以及在这些修复之后，两次 `get-session` 请求 15 秒内都没有回应、App 跳回 `/login`（Nightly 只跑测试运行 46797111122）。每修好一处就暴露下一处。这个任务还让门禁最长路径多出约 15 分钟。

## 决定

- `release-e2e-gate.yml` 在 `xcode-27` 上只运行基于测试桩的 iOS 模拟器 smoke。需要登录的 iOS smoke 和为它构建网页包的任务被删除，iOS 任务不再使用发布 Environment。
- 私有测试脚本保留需要登录的 iOS smoke，供手动运行。
- 只为这个 smoke 存在的 iOS 阶段/原因报告和任务内准备阶段重试，已从 `selfhost-e2e-report.mjs` 和门禁中删除。

## 备选方案

- **把它修稳。** 可行路线是去掉自签 TLS 路径，或把后端移出托管 Mac。两者都要几天，而且失败原因每次都不同，没有证据表明能根治。
- **保留为不阻塞的报告。** 它仍会在每次发布时占用稀缺的 `xcode-27` runner 约 15 分钟，却不挡任何东西。

## 影响

保留的覆盖：基于测试桩的 iOS smoke 在真实 WKWebView 中启动发布用网页包，覆盖原生 Preferences 凭证写入、带 bearer 的会话请求和失效会话清理；Tonbo 门禁用有效账号登录自托管服务，并在 Electron 中跑需要登录的 Cloud 用户流程。失去的覆盖：iOS 上有效会话连上实时 Convex WebSocket 的端到端检查。那两天唯一出现的候选版本缺陷是 WebKit 中 `Window.fetch` 未绑定，它位于基于测试桩的 smoke 同样会走的请求路径上。

## 验证

失败历史来自这段时间的 Nightly 任务记录。保留的覆盖依据 `apps/mobile-capacitor/scripts/test-ios-simulator-smoke.mjs` 的场景和 Tonbo 门禁的测试套件；去掉之后门禁稳定性尚未经过实际运行测量。
