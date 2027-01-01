# Sorbet 认证与本地控制

Status: implemented
Translation: current

[English](2026-11-02-sorbet-acp-authentication.md)

## 摘要

内置 Sorbet 直接使用 `@sorbetai/control` 完成交互式登录、凭据元数据、自定义 Provider 查询、模型刷新与模型目录读取。提示与进度仍复用现有受保护的 Machine RPC 或签名 E2EE owned execution 边界，秘密始终留在目标机器。共享数据目录的锁、原子替换、迁移和引用检查由 Sorbet 负责；Lody 只提供目录，不解析其中的文件。

## 决策与证据

Sorbet 登录调用 `control.authentication.methods()` 与 `control.authentication.login()`，不再启动 ACP 进程。现有 Machine RPC 交互流承载文本、秘密、单选提示与授权进度。远程回复加密给目标机器并绑定请求与交互；秘密默认值不会进入保留进度。行为测试覆盖协商、表单回复和拒绝过期交互。任意表单与终端认证方法仍不受支持。

凭据描述、登出、自定义 Provider 查询、Provider 刷新、可用模型读取以及机器级 Host settings（`sandboxMode`、`network`、`approvalReviewer`、`defaultChildModel`、`harnessFeedback`）直接使用公开的 `@sorbetai/control` package。每次操作都为 `<LodyDataDir>/sorbet` 打开 control、执行请求并关闭 handle。凭据、Provider 或模型变更后，daemon 会将脱敏描述符（`sorbetStore`）镜像到 Machine Flock，供无法直连 RPC 的客户端只读展示。Lody 保留现有 Machine RPC `configId` 校验和 E2EE 授权，但不在内部再复制一套 control 接口，也不再为这些管理调用启动临时 ACP 进程。

`credentials.list()` 只返回 Provider ID 与凭据类型。登录持久化和登出都在 Sorbet 内部完成，因此原始 API key 与 OAuth 凭据不会跨越 Host 边界。Provider 定义和引用检查也由 Sorbet 管理；Lody 不读取或改写 `providers.json`。

每个打开 control 的进程都先执行 `apps/cli/src/agent/sorbet-oauth-flows.ts`，由它调用 pi-ai 的 `registerLazyOAuthFlows()`。pi-ai 通过一个打包器无法静态分析的变量 `import(new URL(spec, import.meta.url))` 懒加载 OAuth flow；不注册时，运行时回退 import 会相对 vite vendor chunk 解析，`chunks/github-copilot.js` 等文件不存在而报 MODULE_NOT_FOUND（pi-ai 1.6.0，桌面打包实测）。`@sorbetai/acp` 不受此影响，因为它的 production composition 注册的是静态导入的 bun flows。发布包 smoke 检查会断言 pi-ai vendor chunk 中注册调用未被 tree-shake 掉。

Lody 将随包 ACP runtime（`@sorbetai/acp`）和 Control（`@sorbetai/control`）固定在同一发布版本（`0.1.0-alpha.56`）。

Sorbet 状态目录继续归 Sorbet 所有，并位于 Sorbet 自己的用户级位置（`SORBET_DATA_DIR`，否则 `~/.sorbet`），供该机器上所有 Lody workspace 与独立 Sorbet 共用。Lody 不设置 `SORBET_DATA_DIR`，也不传自定义 `dataDirectory`；格式、跨进程 mutation lease、原子性、迁移与清理由 Sorbet 负责。一个仅保留一个版本的临时迁移会在目标目录没有内容时，把已有的 `<LodyDataDir>/sorbet` 存储搬过去；下一版移除该迁移。Lody 的文件预览策略显式拦截 `<LodyDataDir>/sorbet`（旧位置）与 `~/.sorbet`，且不解析、导出、预览这些文件，也不声称数据重置会覆盖它们。

## 后果

运行中的 Node Agent 把 Provider 目录保存在内存中。通过独立 Control 进程保存网关后，若不经过共享服务或重载，旧共享 service 看不到新端点。Lody 通过不创建会话的 ACP 连接，请共享 service 创建、修改或删除自定义 Provider；应答不明时不重放写入。这样同一个 service 也能看到更正或移除的端点。连接以 EOF 关闭并启用单进程清理（`singleProcessOnly`），确保在 Windows 上关闭短生命周期 `stdio-cli.js` 连接器时绝不会误杀已分离的 `acp-service.js` 守护进程或活跃会话。跨进程引用检查和写入租约仍由 Sorbet 负责。

Rust daemon 沿用同样的归属。`NodeSorbetControl`（`apps/cli-rs/crates/lody-agent/src/sorbet_control.rs`）通过一次性的 Node helper [`sorbet-control-entry.ts`](../../../../apps/cli/src/sorbet-control-entry.ts) 执行相同的 control 调用，并用自己的 ACP 连接把自定义 Provider 写入交给共享 service。没有用 Rust 重写存储：格式、租约和迁移都归 Sorbet，多一个写入方可能让用户切换引擎后丢失 Provider 或密钥。代价是每次请求启动一个短暂的 Node 进程。helper 失败时只返回错误类名，两个 daemon 返回相同的固定错误文案。存储镜像在后台运行，helper 变慢不会拖慢启动；启动后才接入的工作区，会在下一次五分钟读取或变更时得到镜像。

## 验证

[`apps/cli/src/lib/sorbet-credentials.test.ts`](../../../../apps/cli/src/lib/sorbet-credentials.test.ts) 验证可信的本地 Sorbet 身份校验、直接 control 调用、Provider 操作，以及成功或失败后的 handle 关闭。ACP 认证覆盖仍位于 [`apps/cli/src/agent/acp-authentication.test.ts`](../../../../apps/cli/src/agent/acp-authentication.test.ts)。[`acp-runner.test.ts`](../../../../apps/cli/src/agent/acp-runner.test.ts) 通过协商后的连接验证网关写入，也覆盖回执丢失和扩展不可用。另用随包运行时与回环网关做了隔离验证：无凭据时启动的服务无需重启，新会话就能选中刚配置的模型。未验证真实 OAuth 或模型推理。[`10-sorbet-settings.test.mts`](../../../../apps/cli-rs/parity-e2e/10-sorbet-settings.test.mts) 可对任一 daemon 运行同一条设置流程：创建 Provider、用密钥登录、列出模型、由本地模型端点回答一轮，然后切换引擎并比较存储数据。
