# Internal extensions

Machine definitions and workflow content must be explicitly registered in `internal/index.ts` and bundled with Lody. Persisted catalog entries, manifest paths, RPC input and configuration never authorize loading external code; built-ins default to disabled.

Internal machine callbacks run directly through `workflow/plugin-host.ts` and the existing machine-host dispatcher. Preserve capability checks, encrypted owner grants, turn-bound authority, event readmission and storage isolation. MCP and ACP subprocesses remain owned by `workflow/plugin-workflow-harness.ts`; do not move their executable code into the daemon.

Bump a built-in manifest version when its machine behavior or workflow contribution content changes. The registered manifest determines its generation digest, which fences persisted workflow grants.

Tests may register synthetic internal definitions directly. Do not restore compiler or dynamic-source loading to support fixtures.

Bundled `machine: 'internal'` extensions omit `clientDigest` on machine catalog rows and RPC params; `plugin/session-create` checks exact equality against `undefined`, so callers must omit `clientDigest` rather than sending an empty string, and both client and machine manifests must declare matching `permissions` (for example `sessions.write`).

Internal extensions that keep handles under `ctx.dataDir` close them in their returned cleanup callback and leave `ctx.dataDir` intact in `onUninstall`; `plugin-registry.ts` owns directory removal when `purgeData: true`, and leaving state intact when `close()` throws lets `PluginHost` retry cleanup.

In `internal/feedback-triage`, serialize SQLite mutations with `BEGIN IMMEDIATE` under WAL, refuse store access after `close()` succeeds, preserve workflow state (`status`, `createdAt`, `history`, and omitted `assignee`) on `upsertCard({ overwrite: true })`, keep `listCardsForTool.sourceKeys` unfiltered and uncapped for intake deduplication, and count only active (`pending` + `skipped`) cards in `counts[sourceKind]`.
