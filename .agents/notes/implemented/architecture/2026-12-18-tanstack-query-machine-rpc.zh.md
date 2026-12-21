# 使用 TanStack Query v5 管理请求-响应型 Machine RPC

Status: implemented
Translation: current
PR: [#4686](https://github.com/LodyAI/Lody/pull/4686)

[English](2026-12-18-tanstack-query-machine-rpc.md)

## 摘要

`@lody/components` 中的请求-响应型 Machine RPC 此前普遍依赖各模块手写的 `useEffect` 拉取、generation 计数器与模块级缓存，导致 Lody Agent harness 面板出现点击丢失、控件状态延迟更新以及单次写入触发多条无关 RPC 重拉的问题。`@lody/components` 现引入 `@tanstack/react-query` v5 作为请求-响应型 Machine RPC 的统一异步状态层，并率先完成整个 Sorbet harness 界面的彻底重构。共享机器设置的写入通过 v5 `scope` 串行化并由 `useMutationState` 纯派生第 0 帧乐观态，不污染已确认的服务端缓存；其余手搓 RPC 缓存（GitLab、本地项目文件/skills、MCP 认证面板）留待后续分批迁移。

## 决策

Lody 前端状态遵循三层边界：

- **实时同步状态**留在 Loro CRDT / Machine Flock / Convex 订阅中；写入经 RPC 等待 CRDT 回流的控件（如 `useSessionDefaults`）在请求落定前叠加本地乐观覆盖。
- **请求-响应型 Machine RPC 状态**统一进入 `@tanstack/react-query` v5（`packages/components/src/lib/query-client.ts` 与 `packages/components/src/queries/`），查询键统一前缀为 `['machine-rpc', workspaceId, machineId, domain, ...]`。
- **本地客户端 UI 偏好**留在 Jotai atom 或纯 UI store 中（`lody-harness-v1` 仅保留当前设备选择、profile 默认值/覆盖与引导步骤，不再存放任何远端 RPC 快照）。

`createLodyQueryClient()` 默认关闭 `refetchOnWindowFocus`、`refetchOnReconnect` 与自动 `retry`，并显式设置 `networkMode: 'always'`，以保证离线本地 Electron daemon 仍可读写、切窗口不惊扰远端/E2EE 机器，且重连恢复仍归 `WorkspaceRuntime` 管理。通过 `notifyManager.setScheduler(queueMicrotask)` 在下一渲染帧前提交乐观态，同时保证 React `act()` 与假时钟测试确定性。`RouterContext` 持有 `QueryClient`，`RootComponent` 挂载 `<QueryClientProvider>` 与工作区切换清理守卫（`machineRpcKeys.workspace(previous)`），`EnsureQueryClientProvider` 兼容独立的 Storybook 与单测挂载。

针对可变机器设置（`packages/components/src/queries/sorbet.ts` 的 `useSorbetHostSettingsQuery`），`useMutation` 使用 `scope: { id }` 按 FIFO 顺序串行发送写请求，不再丢弃写入中的点击；成功时直接通过 `setQueryData` 写入 daemon 返回的合并结果而不触发 store 列表重拉；仅在写失败且队列排空时定向失效 `host-settings`。展示值由 `useMutationState` 取出全部 pending patch 经 `applySorbetHostSettingsPatch` 依次折叠到 `query.data` 上，跨面板共享状态并避免手动快照回滚竞态。当 `access !== 'store'` 时，只读 Machine Flock `sorbetStore` 镜像保持直接派生，绝不写入 RPC 缓存。

## 否决的备选方案

- **在 `SorbetBridge` 原地打补丁**（补本地点击队列并收窄 `hostSettingsGeneration`）：否决。`useEffect` 同步外部 store 仍混淆服务端与客户端状态，每次 RPC 返回都触发 `localStorage` 序列化，切设备清空单槽缓存，且无法解决全仓 27+ 处手搓缓存的重复建设。
- **仅迁移 Host settings 同时保留 `SorbetBridge` 其余拉取器**：否决。在同一界面并存 `version` 自增、模块级 `painted*Key` / `currentActions` 单例与 TanStack Query 会保留分裂的所有权与刷新风暴。
- **在 `onMutate` 直接改写缓存并保存 `previous` 快照回滚**：否决。多字段设置连续快点时，先发请求成功或失败回滚会与排队中的后发 patch 产生竞态，造成界面回跳或覆盖新字段。

## 后果

- `packages/components/src/components/harness/store.ts` 不再保存远端 Sorbet 字段，切设备不再清空其他机器数据，RPC 返回不再写入 `localStorage`。
- `packages/components/src/components/harness/sorbet.tsx` 移除全部 3 个 `useEffect` 拉取器、`version`/`generation` 计数器及模块全局 `painted*Key` / `currentActions` / `currentHostSettingsUpdate` 单例。
- 其余手搓 RPC 缓存（`use-gitlab-machine-repos.ts`、`use-gitlab-mr-details.ts`、`use-local-project-file-paths.ts`、`use-project-skills.ts`、`mcp-authentication-panel.tsx`）本次未迁移，后续按域逐步迁入 `packages/components/src/queries/`。

## 验证

- [Harness 可达性与乐观写入测试](../../../../packages/components/tests/harness-sorbet-reachability.test.tsx)覆盖 Host settings 帧 0 乐观更新、快速连点 FIFO 串行不闪回且不触发无关 store RPC、写失败回滚并仅重读 host-settings、多机缓存隔离、remount SWR 保留以及只读 Flock 镜像隔离。
- [Harness 面板测试](../../../../packages/components/tests/harness-surface.test.tsx)覆盖 Autonomy 卡片帧 0 乐观选中与拒绝回滚，以及 Models/Providers/Permissions 既有契约。
- [Harness 本地 store 测试](../../../../packages/components/tests/harness-store.test.ts)覆盖纯本地偏好持久化、`reconcileProfileModels` 与 `applySorbetHostSettingsPatch` 合并/清除语义。
- 以上单测不覆盖真实 Electron 多窗口 E2EE 网络延迟及 `harness/` 之外的后续迁移模块。
