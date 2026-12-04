# Machine-Scoped Git Hosts (`apps/cli/src/lib/git-hosts/`)

Cross-module architecture and security invariants live in
[git-hosts architecture](../../../../../.agents/docs/git-hosts.md).

## Module Index

- `instance-store.ts` — Loads and saves non-secret host configs (`~/.lody/git-hosts.json`) and
  machine-local credentials (`~/.lody/git-host-credentials.json`, mode `0600`), plus remote URL
  matching against configured/discovered hosts and SSH aliases.
- `glab-discovery.ts` — Read-only discovery of hosts and tokens from `glab-cli/config.yml` across
  standard XDG/macOS/Windows locations.
- `discovery.ts` — Aggregates self-hosted GitLab candidates from registered local projects' Git
  remotes (via `@lody/shared/node/process`), `glab` config, `~/.ssh/config` `Host`/`HostName`
  entries, and `GITLAB_HOST`, with bounded live probing.
- `gitlab-credential-resolver.ts` — Resolves per-instance tokens (`auto` / `pat` / `env` / `cli`)
  and derives stable quota scope identifiers without exposing token bytes.
- `gitlab-client.ts` — GitLab API transport supporting custom subpaths, enterprise CA PEM bundles,
  per-instance `insecureSkipVerify`, GraphQL batched MR/pipeline queries, and automatic fallback to
  REST API v4.
- `control.ts` — Entry point for `machine/git-host-control` RPC and `lody git-host` CLI commands
  (`list`, `discover`, `upsert`, `remove`, `test`).
- `index.ts` — Public exports for the CLI daemon, PR reconciler, and commands.
- `git-hosts.test.ts` — Unit and mock-server tests covering URL/subpath parsing, credential
  resolution, GraphQL → REST v4 fallback, `0600` credential persistence, and candidate auto-discovery.
