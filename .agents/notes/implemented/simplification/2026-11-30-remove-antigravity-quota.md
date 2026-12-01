# Remove Antigravity subscription quota querying and display

Status: implemented
Translation: current

[中文](2026-11-30-remove-antigravity-quota.zh.md)

## Abstract

Lody previously queried and displayed subscription quota for builtin Antigravity (`agy --print /usage --output-format json`) and legacy registry `antigravity-acp` (an isolated `/usage` ACP prompt). To avoid policy and user-agreement uncertainty around automated external quota reads through the AGY CLI, Lody removes Antigravity quota capability projection, query execution, and UI display while retaining normal Antigravity sessions, authentication, per-turn token usage, and other providers' quota features. Existing cached capability flags and persisted rate-limit rows for Antigravity are ignored by shared readers and cleared from Machine Flock on subsequent capability writes, so stale quota does not persist in settings, composer, discovery, or widgets.

## Decision

- Delete the dedicated Antigravity quota reader module and remove the Antigravity quota query branches in `apps/cli/src/agent/acp-runner.ts` and `apps/cli/src/agent/acp-capability-normalization.ts`, leaving `queryLocalAcpRateLimits` purely on the Core `rateLimits.query` contract.
- Mark builtin `antigravity` and legacy registry `antigravity-acp` ineligible in `packages/shared/src/subscription-quota.ts` so every shared eligibility gate (`canShowSubscriptionRateLimits`, daemon `refreshProviderRateLimits`, automation capacity refresh, and the iOS quota widget) immediately refuses display and refresh even when older cached capabilities remain present.
- Bump `ACP_CAPABILITY_CACHE_VERSION` to 13 and strip cached `rateLimits` from Antigravity entries in `getReadableAcpCapabilityCacheEntry`.
- Filter persisted Antigravity rate-limit rows in `getMachineFlockRateLimits`, `getAgentRateLimitEntries`, `MachineQuotaCompact`, and `ResourceDiscovery` (`agentConfigQuotaResetAt` and `summarizeMachineQuota`), guard `MachineDocument.updateRateLimits` against new writes, and delete stale provider rate-limit rows in `MachineDocument.updateAcpCapabilities` when Antigravity capabilities update.

## Alternatives considered

- **Keep display for cached rows and only stop new queries.** Rejected: users with existing Machine Flock or browser caches would keep seeing stale, frozen percentages and potentially stale `quota_exhausted` availability in discovery/MCP until manual deletion.
- **Keep legacy `antigravity-acp` `/usage` while removing only `agy --print /usage`.** Rejected: both paths exist solely to fetch Antigravity user subscription quota outside a native Core extension and carry the same ambiguity.

## Consequences and limits

- Antigravity remains a supported builtin provider for sessions, authentication, skills, ask-question forms, and per-turn token/context accounting (`antigravity-usage.ts`).
- Other providers (Codex, Claude Code, Grok, Kimi, and Core-declaring custom ACP providers) keep their subscription quota display and refresh behavior unchanged.
- Partially supersedes [on-demand Provider quota refresh](../architecture/2026-10-13-provider-quota-refresh.md). Do not reintroduce Antigravity quota probing without explicit product approval and clear upstream contract guidance.

## Verification

Deterministic tests with synthetic fixtures cover:

- `packages/shared/tests/subscription-quota.test.ts`, `packages/shared/tests/ai-capability-cache.test.ts`, and `packages/shared/tests/machine-flock.test.ts` (eligibility rejection, cached capability stripping, Flock row filtering).
- `apps/cli/src/agent/acp-runner.test.ts`, `apps/cli/src/agent/acp-capabilities.test.ts`, `apps/cli/tests/acp-capability-normalization.test.ts`, `apps/cli/src/lib/loro/machine-document-capabilities.test.ts`, `apps/cli/tests/session-execution-service-inbox.test.ts`, and `apps/cli/src/lib/resource-discovery.test.ts` (no Antigravity quota invocation, stale Flock cleanup, preserved Core quota for other providers).
- `packages/components/tests/session-usage.test.ts`, `packages/components/tests/session-usage-popover.test.tsx`, and `packages/components/tests/provider-row-reauthentication.test.tsx` (hidden stale Antigravity quota in UI while preserving context window usage and other providers).

No live user AGY account or quota endpoint was invoked during verification.
