# 发布门禁稳定性

Status: implemented
Translation: current

[English](2026-12-02-release-gate-stability.md) | 中文

## 摘要

2026-11-30 到 2026-12-02 之间没有一次 Nightly 完整跑绿；大部分失败来自托管 macOS runner 始终没有开始任务，以及脆弱的测试夹具，而不是候选版本本身的缺陷。现在 main 的每次推送不再启动 macOS 任务。runner 失败只在重试不会重复任何验证的地方自动重试，最不稳定的夹具测试不再挡发布，夹具改动也可以在不发布的情况下试跑。"发布最近一个全绿提交而不是 main"被考虑过并推迟：夹具不稳时很难出现全绿提交。

## 问题

按 Actions 任务记录给这段时间 16 次 Nightly 及其重跑归类根因：

| 原因                                                                                                                                                                                               | 次数    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| iOS 门禁任务始终没分到 `xcode-27` runner，15 分钟到 2 小时后被取消                                                                                                                                 | 9 次    |
| 夹具缺陷：测试脚本调用已删除的接口、Preferences 写入绕过 `cfprefsd`、共用模拟器留着旧信任库、Tonbo 端口冲突、bash 空数组、轮询错误未处理、Android 收尾卡到 35 分钟超时、4 核 runner 上的 E2EE 超时 | 约 8 个 |
| 候选版本缺陷：WebKit 中 `Window.fetch` 未绑定、会话请求 8 秒超时、main 上注释行数超标                                                                                                              | 3 个    |
| 其他基础设施：CDN HTTP 618、Windows pnpm 缓存、macOS 磁盘映像卸载、main 改了 workflow 后打 tag 被拒                                                                                                | 4 类    |

当时 main 每天约 27 次推送，每次启动三个 macOS 任务（`macos-product-tests` 的 `macos-15` 和 `xcode-27`，以及 iroh 原生模块的 macOS 分支），每个占用 runner 最长一小时，发布门禁的 iOS 任务排在它们后面。

## 决定

- Darwin 产品覆盖（含 iroh 原生模块）在 `macos-product-tests.yml` 中每天对最新 main 跑一次，比 Nightly 门禁早 8 小时。PR 和 main 推送都不再启动 macOS 任务。约束规则见 [workflow security](../../../../.github/workflow-security.md#darwin-coverage)。
- `release-runner-retry.yml` 只在失败的任务要么没分到 runner、一步没跑，要么是 Stable 发布任务且唯一失败的步骤是在等同一次运行的门禁时，重跑失败的发布运行，最多到第 3 次尝试。
- 需要登录的自托管 iOS smoke 不再作为发布门禁；[去掉它](../testing/2026-12-02-ios-auth-smoke-out-of-release-gate.zh.md)取代了此前对其准备阶段的任务内重试。
- 门禁每次运行只解析一次私有测试脚本的提交；所有门禁任务、Tonbo 机器和重跑都用它。Nightly 的 `mode=gate-only` 配合 `harness_ref` 可以在不发布的情况下试跑未合入的夹具分支。
- Nightly 打 tag 因缺少 `workflows` 权限被拒时，以警告结束：tag 只用于让定时运行跳过未变化的 main，而被拒本身说明 main 已经变了。
- Android 收尾会结束模拟器整个进程组，`adb` 清理调用有时限，测试桩服务器会关闭残留连接。

## 备选方案

- **发布最近一个全绿提交。** 在 main 上持续跑门禁，Nightly 发布最新通过的提交。只有失败多为真回归时才有用；失败主要来自夹具和 runner 时，很难出现全绿提交。夹具失败变少后再考虑。
- **按平台分别放行。** iOS 门禁失败只拦 iOS。owner 决定保持全平台一起放行。
- **发布门禁专用 Mac。** 去掉每次推送的 macOS 任务后托管池已经空出来，暂不需要；如果门禁仍在等 `xcode-27` 再考虑。

## 影响

只在 Darwin 上出现的回归在一天内发现，而不是在推送它的那个提交上发现。真正的门禁失败仍然会挡住发布，仍需要人处理；自动路径只覆盖一步没跑的任务，以及在等这类门禁的发布任务。

## 验证

`release-runner-retry.test.mjs` 固定了重试策略；该策略也用上面记录的真实运行验证过，只会重跑失败全是"没分到 runner"的那几次。`native-startup-smoke-lib.test.mjs` 证明结束进程组后，忽略 SIGTERM 的子进程持有的输出也会释放。Android 卡住的原因是从代码判断的，那次任务日志没能取到。对 Nightly 成功率的整体效果尚未测量。
