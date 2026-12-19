# TanStack Query v5 for request-response Machine RPCs

Status: implemented
Translation: current
PR: [#4686](https://github.com/LodyAI/Lody/pull/4686)

[中文](2026-12-18-tanstack-query-machine-rpc.zh.md)

## Abstract

Request-response Machine RPCs in `@lody/components` previously relied on per-feature `useEffect` fetchers, generation refs, and module-level caches, causing dropped clicks, delayed control updates, and multi-RPC refetch storms in the Lody Agent harness surface. `@lody/components` now adopts `@tanstack/react-query` v5 as the shared async state layer for request-response Machine RPCs, starting with the complete Sorbet harness surface. Mutations on shared machine settings serialize via v5 `scope` and derive frame-0 optimistic values from `useMutationState` without mutating the verified server cache; remaining hand-rolled RPC caches (GitLab, local project files/skills, MCP auth panels) remain to be migrated in follow-up work.

## Decision

Lody frontend state follows a three-layer boundary:

- **Realtime synced state** stays in Loro CRDT / Machine Flock / Convex subscriptions; RPC-backed writes that await CRDT round-trip (such as `useSessionDefaults`) overlay local optimistic state until settled.
- **Request-response Machine RPC state** lives in `@tanstack/react-query` v5 (`packages/components/src/lib/query-client.ts` and `packages/components/src/queries/`), keyed by `['machine-rpc', workspaceId, machineId, domain, ...]`.
- **Local client UI preferences** stay in Jotai atoms or local UI stores (`lody-harness-v1` holds only active device selection, profile defaults/overrides, and onboarding step progress, never remote RPC snapshots).

`createLodyQueryClient()` sets `networkMode: 'always'`, `refetchOnWindowFocus: false`, `refetchOnReconnect: false`, and `retry: false` so local Electron daemons remain writable while offline, window switches never hammer remote/E2EE machines, and transport recovery stays owned by `WorkspaceRuntime`. `notifyManager.setScheduler(queueMicrotask)` commits optimistic mutation updates before the next frame and keeps React `act()` and fake-timer tests deterministic. `RouterContext` carries the `QueryClient`, `RootComponent` mounts `<QueryClientProvider>` with a workspace-change eviction guard (`machineRpcKeys.workspace(previous)`), and `EnsureQueryClientProvider` supports standalone stories and tests.

For mutable machine settings (`useSorbetHostSettingsQuery` in `packages/components/src/queries/sorbet.ts`), `useMutation` uses `scope: { id }` for FIFO serial wire execution instead of dropping concurrent clicks, writes the daemon's post-merge response directly via `setQueryData` instead of refetching unrelated store lists, and invalidates only `host-settings` on error once no queued write remains. Display state folds pending patches from `useMutationState` over `query.data` with `applySorbetHostSettingsPatch`, eliminating manual rollback races across panels. Read-only Machine Flock `sorbetStore` mirrors stay outside the RPC query cache when `access !== 'store'`.

## Alternatives considered

- **Patching `SorbetBridge` in place** (adding a local click queue and narrowing `hostSettingsGeneration`): rejected because `useEffect`-to-external-store synchronization still mixed server and client state, flushed `localStorage` on every RPC read, wiped single-slot caches on device switches, and left 27+ other RPC call sites reinventing caches.
- **Migrating only Host settings while retaining `SorbetBridge` fetchers**: rejected because leaving `version` bumps and module-global `painted*Key` / `currentActions` refs alongside TanStack Query preserved the split ownership and refetch storms inside the same surface.
- **Manually mutating query cache in `onMutate` with snapshot rollback**: rejected for rapid sequential clicks on a multi-field object because rolling back or settling an earlier patch while a later queued patch is still in flight causes backward jumps or clobbers the newer field.

## Consequences

- `packages/components/src/components/harness/store.ts` no longer stores or wipes remote Sorbet fields on device switches or writes `localStorage` on RPC responses.
- `packages/components/src/components/harness/sorbet.tsx` removes its three `useEffect` fetchers, `version`/`generation` counters, and module-level `painted*Key` / `currentActions` / `currentHostSettingsUpdate` singletons.
- Remaining hand-rolled RPC caches (`use-gitlab-machine-repos.ts`, `use-gitlab-mr-details.ts`, `use-local-project-file-paths.ts`, `use-project-skills.ts`, `mcp-authentication-panel.tsx`) are not migrated in this change and should adopt `packages/components/src/queries/` incrementally.

## Verification

- [Harness reachability and optimistic mutation tests](../../../../packages/components/tests/harness-sorbet-reachability.test.tsx) cover frame-0 optimistic Host settings updates, FIFO rapid-click serialization without flicker or store RPC storms, failed-write rollback with targeted single-RPC revalidation, multi-machine cache isolation, stale-while-revalidate remounts, and read-only Flock mirror isolation.
- [Harness surface tests](../../../../packages/components/tests/harness-surface.test.tsx) cover frame-0 optimistic Autonomy selection and refusal rollback alongside Models, Providers, and Permissions behavior.
- [Harness store tests](../../../../packages/components/tests/harness-store.test.ts) cover pure local preference persistence, `reconcileProfileModels`, and `applySorbetHostSettingsPatch` merge/clear semantics.
- Live multi-window Electron E2EE latency and follow-up migrations outside `harness/` are not exercised by these unit suites.
