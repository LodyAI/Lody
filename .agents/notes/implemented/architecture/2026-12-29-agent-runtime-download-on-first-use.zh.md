# Agent runtime 在首次使用时下载

Status: implemented
Translation: current

[English](2026-12-29-agent-runtime-download-on-first-use.md)

## 摘要

桌面端 onboarding 会给每个新用户下载 Kimi、Codex 和 Claude 的 runtime，在 macOS arm64 上约 266 MB，不管用户用哪个 Agent。添加 Agent、应用启动时的自动能力刷新也会下载缺少的 runtime。现在，只有用户第一次运行某个 Agent，或主动测试、刷新、登录、下载它时，才会下载对应的 runtime。代价是第一次运行要等下载，而在此之前添加的 Agent 未经验证就会发布。

## 决定

- Onboarding 不再有后台下载。
- runtime 缺失时，两个后台的 Provider 设置流程都不探测，直接发布托管 Agent。绑定独立账号的配置仍会先等待登录，因为不启动进程也能知道登录没完成。
- 不带 `force` 的 `machine/acp-capabilities-refresh` 会返回失败，不会下载。`force` 本来就表示用户主动要求，所以规则放在后台，对所有客户端生效，包括旧版本。
- 已安装的 runtime 仍在后台更新。

Pi 是例外：`piPath` 指的是 Lody 下载的适配器背后的 CLI，所以配置了自有路径的 Pi 仍算需要下载。

## 备选方案

- **只预下载本机检测到的 Agent。** 可以避免下载用不到的 Agent，但有登录文件不代表用户会在 Lody 里运行它；产品负责人选择等到真正使用时再下载。
- **添加时下载，验证后再发布。** 能保留"已发布的 Agent 都可用"的保证，但添加不等于使用。

## 影响

新添加的 Agent 如果密钥错误或没有登录，会在第一次运行时才暴露，而不是在添加时，除非用户点了测试。在此之前，模型列表来自静态目录（如果有）。本次改动之前的后台仍会在设置时下载。

## 验证

`apps/cli/src/lib/provider-setup-manager.test.ts`、`apps/cli/tests/session-execution-service-turns-part-2.test.ts` 和 `apps/cli-rs/crates/runtime/src/managed_profile/tests.rs` 覆盖了设置和刷新规则。尚未在打包的桌面应用里走过首次启动。
