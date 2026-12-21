# Machine-Scoped Git Hosts (`apps/cli/src/lib/git-hosts/`)

Binding invariants live in [AGENTS.md](AGENTS.md); cross-module architecture
lives in [git-hosts architecture](../../../../../.agents/docs/git-hosts.md).

## Module Index

- `gitlab-protocol.ts` — Pure, zero-I/O GitLab protocol mappers: MR status,
  pipeline CI rollup, mergeability, `/api/v4/version` probe fingerprinting,
  GraphQL/REST observation parsing, `x-next-page` and rate-limit header
  parsing, HTTP error classification, and structured TLS error detection.
- `gitlab-transport.ts` — Effect `Semaphore`-bounded GitLab HTTP client with
  per-instance undici TLS dispatcher caching (`caFile` / `insecureSkipVerify`),
  GraphQL batched MR/pipeline queries, automatic REST v4 fallback, and shared
  `apiRequest` transport for REST endpoints.
- `gitlab-mr-api.ts` — Bounded GitLab REST v4 operations for in-app MR details,
  paginated commits/diffs (with single `per_page=100` → `20` downgrade on HTTP
  500, 256 KiB per-file and 1.5 MiB total caps, and `404`/`405`-only `/changes`
  fallback), lazy raw file pairs, MR review/merge actions, and project/branch
  browsing.
- `host-store.ts` — Machine-local persistence for `~/.lody/git-hosts.json` and
  `0600` `~/.lody/git-host-credentials.json` (mtime-cached), read-only
  `glab-cli/config.yml` discovery, and per-instance credential resolution.
- `discovery.ts` — Aggregates self-hosted GitLab candidates from registered
  local project remotes, `glab` config, `~/.ssh/config`, and `GITLAB_HOST`
  under bounded per-probe and total timeout budgets.
- `service.ts` — `GitHostService` facade and `handleMachineGitHostControl` RPC
  entry point encapsulating the store, transport, probes, and lifecycle disposal.
- `index.ts` — Narrow public exports for the CLI daemon, PR reconciler, and
  `lody git-host` commands.
- `git-hosts.test.ts` — Behavioral unit tests for `glab` parsing, `0600`
  persistence, credential precedence, GraphQL → REST v4 fallback, HTTP error
  classification, RPC token secrecy, and candidate auto-discovery.
