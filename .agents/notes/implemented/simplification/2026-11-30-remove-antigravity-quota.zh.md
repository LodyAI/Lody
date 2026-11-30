# 移除 Antigravity 订阅额度查询与展示

Status: implemented
Translation: current

[English](2026-11-30-remove-antigravity-quota.md)

## 摘要

Lody 此前为内置 Antigravity（`agy --print /usage --output-format json`）与旧版 registry `antigravity-acp`（隔离的 `/usage` ACP prompt）提供订阅额度查询与展示。为规避通过 AGY CLI 自动查询额度的用户协议与策略边界不确定性，Lody 移除了 Antigravity 的额度能力投影、查询执行与界面展示，同时完整保留 Antigravity 正常连接、登录认证、单轮 token 统计及其他 Provider 的订阅额度能力。共享读取器会忽略旧缓存中的 Antigravity 额度能力标记与持久化额度行，并在后续能力写入时清理 Machine Flock 中的旧记录，避免设置页、输入框、资源发现或小组件继续呈现过时额度。

## 决策

- 删除专用的 Antigravity 额度读取模块，并移除 `apps/cli/src/agent/acp-runner.ts`、`apps/cli/src/agent/acp-capability-normalization.ts` 中的 Antigravity 额度查询分支，使 `queryLocalAcpRateLimits` 仅保留标准 Core `rateLimits.query` 路径。
- 在 `packages/shared/src/subscription-quota.ts` 中将内置 `antigravity` 与旧版 registry `antigravity-acp` 标记为不适用，使所有共享门控（`canShowSubscriptionRateLimits`、daemon 的 `refreshProviderRateLimits`、自动化容量刷新及 iOS 额度小组件）即使面对旧缓存能力标记也立即拒绝展示与刷新。
- 将 `ACP_CAPABILITY_CACHE_VERSION` 升至 13，并在 `getReadableAcpCapabilityCacheEntry` 中剥离旧缓存 Antigravity 条目的 `rateLimits` 字段。
- 在 `getMachineFlockRateLimits`、`getAgentRateLimitEntries`、`MachineQuotaCompact` 与 `ResourceDiscovery`（`agentConfigQuotaResetAt`、`summarizeMachineQuota`）中过滤历史 Antigravity 额度行；在 `MachineDocument.updateRateLimits` 拒绝新写入，并在 `MachineDocument.updateAcpCapabilities` 更新 Antigravity 能力时清理该配置残留的 Flock 额度行。

## 备选方案

- **仅停止新查询但保留旧缓存展示。** 放弃：已有 Machine Flock 或浏览器缓存的用户会持续看到冻结的旧百分比，资源发现与 MCP 还可能因旧数据误报 `quota_exhausted`。
- **仅移除 `agy --print /usage` 而保留旧版 `antigravity-acp` 的 `/usage`。** 放弃：两条路径均用于在缺少原生 Core 扩展的情况下读取 Antigravity 用户订阅额度，面临同类边界不确定性。

## 影响与限制

- Antigravity 继续作为内置 Provider 正常支持会话运行、认证、技能、提问表单以及单轮 token／上下文统计（`antigravity-usage.ts`）。
- 其他 Provider（Codex、Claude Code、Grok、Kimi 及声明 Core 能力的自定义 ACP Provider）的订阅额度展示与刷新保持不变。
- 部分取代[按需刷新 Provider 订阅额度](../architecture/2026-10-13-provider-quota-refresh.zh.md)。未经明确产品确认与清晰的上游契约依据，不得重新引入 Antigravity 额度探测。

## 验证

基于合成数据的确定性测试覆盖：

- `packages/shared/tests/subscription-quota.test.ts`、`packages/shared/tests/ai-capability-cache.test.ts` 与 `packages/shared/tests/machine-flock.test.ts`（资格拒绝、旧能力缓存剥离、Flock 额度行过滤）。
- `apps/cli/src/agent/acp-runner.test.ts`、`apps/cli/src/agent/acp-capabilities.test.ts`、`apps/cli/tests/acp-capability-normalization.test.ts`、`apps/cli/src/lib/loro/machine-document-capabilities.test.ts`、`apps/cli/tests/session-execution-service-inbox.test.ts` 与 `apps/cli/src/lib/resource-discovery.test.ts`（不再触发 Antigravity 额度查询、清理旧 Flock 行、保留其他 Provider 的 Core 额度能力）。
- `packages/components/tests/session-usage.test.ts`、`packages/components/tests/session-usage-popover.test.tsx` 与 `packages/components/tests/provider-row-reauthentication.test.tsx`（UI 隐藏旧 Antigravity 额度缓存，同时保留上下文占用与其他 Provider 额度）。

验证全程未使用真实用户的 AGY 账户或在线额度接口。
