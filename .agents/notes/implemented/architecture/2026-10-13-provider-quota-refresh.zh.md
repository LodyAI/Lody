# 按需刷新 Provider 订阅额度

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/1535

[English](2026-10-13-provider-quota-refresh.md)

## 摘要

Composer 和 Agent 设置原先只展示缓存额度，没有主动获取当前值。Lody 现在把 Core 已有的 `rateLimits` 能力投影到 Provider 缓存，在符合条件的界面可见时发起独立查询。daemon 拥有短生命周期 ACP 进程并独立查询，不创建会话。失败或语义含糊的空结果保留原额度；完整快照替换和更新时间仍留待后续实现。此处原本包含的 Antigravity 兼容读取器已移除，见[移除 Antigravity 订阅额度](../simplification/2026-11-30-remove-antigravity-quota.zh.md)。

## 契约与职责

Core 已定义 `_lody/rate_limits/get` 和 `{version: 1, query?: true}`，共享查询契约保持不变。展示要求运行时能力声明；刷新额外要求 `query: true` 和 Machine 协议 `providerRateLimitsRefresh: 1`。仅支持推送的 Provider 可以展示缓存。builtin 的凭据／账户覆盖配置、品牌路由、Codex API-key profile 以及 Antigravity Provider 均不适用；自定义 ACP Provider 对自己声明的账户语义负责。

共享 UI hook 在 composer／Provider 激活、页面回到前台、popover 打开时刷新。workspace runtime 合并请求，使用已有本地控制或 Machine RPC 路由，随后协调已有 Flock handle。没有轮询、新订阅、猜测百分比或加载遮罩。

RPC 只接受已保存的 config ID 和路由标识。daemon 固定配置，复用既有启动和 profile 凭据解析，依次执行 initialize 与 Core 查询。禁用 terminal、文件系统和权限授予。Core 查询不创建会话。builtin 检查运行时已安装，避免自动安装；自定义／registry 命令保留既有启动器行为。成功返回前终止自有进程。若无法确认清理完成，则隔离该 Provider 直到 daemon 重启，避免反复生成替代进程。

请求按 Provider 和配置指纹共享所有者：成功缓存 15 秒，失败退避 5 秒，限制已完成元数据数量。并发启动沿用 ACP admission。配置变更等待前一个底层操作结束。UI 卸载不会终止共享工作。进程启动后查询超时为 20 秒，总体 signal 为 45 秒。

## Antigravity 兼容（已移除）

早期版本曾为旧版 registry `antigravity-acp`（通过隔离的 `/usage` ACP 会话）与内置 Antigravity（通过 `agy --print /usage --output-format json`）投影兼容额度读取器。两者及其能力投影已在[移除 Antigravity 订阅额度](../simplification/2026-11-30-remove-antigravity-quota.zh.md)中移除，以规避外部额度探测在用户协议边界上的不确定性。

## 持久化与顺序

推送和查询都使用已有 Provider 额度 writer。推送 revision 阻止较晚返回的查询覆盖新推送；写入前及 Flock 串行 writer 内再次检查配置身份。Provider key 支持自定义 agent 标识往返，legacy key 继续校验 builtin 类型。保持[Provider 隔离决策](../bug-fix/2026-09-30-provider-rate-limit-isolation.zh.md)。

Claude／Kimi v1 adapter 可能把上游失败编码为空快照。因此空查询视为未成功并保留旧行；非空结果只 upsert 返回的 bucket，不删除缺失项。本次不持久化或展示新鲜度时间。严格区分空结果与错误、完整快照替换，需要后续 adapter 契约变更。

## 替代方案与生命周期评估

复用对话连接可避免冷启动，但取消和凭据身份会耦合对话所有权。本次始终拥有独立只读连接。Core 保留公共协议定义，adapter 保留厂商请求，UI 不读取厂商凭据。

Effect feature/fix 评估发现 ACP 启动、启动 gate／transport 和 Loro 协调仍为 Promise 生命周期边界。原生迁移需要尚未完成的依赖，会超出此单元范围。因此 cache 使用小型显式 Promise owner，不宣称完成原生 Effect 迁移。更大范围继续由[迁移路线图](../../proposed/architecture/2026-09-27-effect-lifecycle-migration-roadmap.md)管理。

## 验证范围

确定性测试覆盖无会话 initialize／query、能力声明、并发合并与退避、配置和推送竞态、清理隔离、严格本地路由、Machine RPC 响应、自定义 Provider key 和 UI 能力门控。`apps/cli/src/agent/acp-runner.test.ts` 的合成 ACP 流测试覆盖 Core 额度协商；不提交捕获的用户对话。

合成协议测试不能证明已发布托管运行时产物兼容。临时版本元数据夹具不能替代匹配安装产物的验证。adapter 依赖版本和根锁文件必须保持一致，才能完成 CI 的 frozen install；workspace 的发布等待策略继续适用。
