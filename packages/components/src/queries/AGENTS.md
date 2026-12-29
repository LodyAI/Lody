# Machine RPC queries

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Parent `AGENTS.md` files also apply.

- Request-response Machine RPC state in `@lody/components` uses `@tanstack/react-query` v5 (`src/lib/query-client.ts`, `src/queries/`) keyed by `['machine-rpc', workspaceId, machineId, domain, ...]`. Do not add new `useEffect` + `generationRef` + module-global cache fetchers or store remote RPC snapshots in local UI stores.
- Shared mutable machine settings serialize writes with TanStack Query v5 `scope: { id }` and derive frame-0 optimistic display state from `useMutationState` without mutating the verified server cache; failed writes invalidate only their own query key.
- Read-only Machine Flock mirrors (`access !== 'store'`) stay derived directly from Flock rows and never enter the RPC query cache.
- Decision rationale and rollout status: [TanStack Query for Machine RPC](../../../../.agents/notes/implemented/architecture/2026-12-18-tanstack-query-machine-rpc.md).
