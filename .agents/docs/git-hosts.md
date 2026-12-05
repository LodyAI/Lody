# Machine-Scoped Git Hosts (GitLab & Self-Hosted Git)

This document explains how Lody models non-cloud Git hosts — starting with `gitlab.com` and
self-hosted GitLab — across `@lody/shared`, `@lody/loro-streams-rpc`, `apps/cli`, and
`@lody/components`. Binding invariants live in
[git-hosts AGENTS](../../apps/cli/src/lib/git-hosts/AGENTS.md),
[pr-poller AGENTS](../../apps/cli/src/lib/pr-poller/AGENTS.md), and
[shared AGENTS](../../packages/shared/AGENTS.md).

## Separation from Hosted GitHub App

Lody intentionally keeps two integration planes distinct instead of forcing GitLab through
`CloudPort`:

- **Hosted GitHub App (`CloudPort`)**: workspace-level cloud installation, OAuth personal identity,
  webhook ingestion, and in-app PR review tabs.
- **Machine-scoped Git hosts (`git-hosts`)**: configured per machine, executed directly by that
  machine's CLI daemon over the machine's own network/VPN/TLS trust store. Works identically in
  Cloud and Open-Source Local builds with zero product-cloud requests.

```mermaid
flowchart LR
  UI["Settings -> Git integrations\n(packages/components)"]
  RPC["Sealed machine/git-host-control\n(packages/loro-streams-rpc)"]
  CLI["CLI daemon git-hosts\n(apps/cli/src/lib/git-hosts)"]
  Store["~/.lody/git-hosts.json\n~/.lody/git-host-credentials.json (0600)"]
  Poller["PR/MR Reconciler\n(apps/cli/src/lib/pr-poller)"]
  GL["gitlab.com / Self-Hosted GitLab\n(GraphQL -> REST v4 fallback)"]

  UI --> RPC --> CLI
  CLI --> Store
  CLI --> GL
  Poller --> CLI
```

## Layer Responsibilities

1. **Shared contract (`packages/shared`)**
   - `packages/shared/src/git-host.ts` defines `RemoteRepoRef` (`provider`, `hostKey`, `baseUrl`,
     `projectPath`), machine host summaries/inputs, `DiscoveredGitHostCandidateSchema`, URL
     normalization (ports, HTTP/HTTPS, relative subpaths like `/gitlab`), and RPC schemas.
   - `packages/shared/src/pull-request-url.ts` parses GitHub PR URLs and GitLab MR URLs (`/-/merge_requests/<iid>`),
     handling nested subgroups and stripping instance subpaths when matching `hostKey`.
   - `packages/shared/src/session-pull-requests.ts` carries `RemoteRepoRef` metadata and provider-aware
     PR/MR link projection across session records.
   - `packages/shared/src/node/file-preview-path-policy.ts` denylists `git-host-credentials.json` so
     tokens cannot be read through file preview surfaces.
2. **Sealed machine RPC (`packages/loro-streams-rpc`)**
   - `packages/loro-streams-rpc/src/machine-rpc-server.ts` routes `machine/git-host-control` through
     sealed `prepare`/`execute` envelopes (`MachineGitHostRequestSecretEnvelopeSchema` /
     `MachineGitHostResultSecretEnvelopeSchema`) and redacts `token` fields from server logs.
   - Protocol capability `gitHostControl: 1` covers host management (`list`, `discover`, `upsert`,
     `remove`, `test`); `gitHostControl: 2` adds MR review (`mr-get-details`, `mr-get-changes`,
     `mr-get-file-content`, `mr-action`) and managed repository browsing (`list-repos`,
     `list-branches`).
3. **Machine runtime & CLI (`apps/cli`)**
   - `apps/cli/src/lib/git-hosts/` owns persistence, `glab` discovery, candidate auto-discovery,
     credential resolution, TLS customization (`caFile` / per-instance `insecureSkipVerify`), the
     GitLab GraphQL + REST v4 client, and `gitlab-mr-api.ts` for MR review/actions and repo/branch
     browsing. See the module index in [git-hosts README](../../apps/cli/src/lib/git-hosts/README.md).
   - `apps/cli/src/session/session-manager.ts` and `apps/cli/src/session/worktree/worktree-manager.ts`
     support `project.kind === 'gitlab'` managed bare-repo worktrees under
     `<dataDir>/repos/gitlab---<hostSlug>---<sha256_12>/{bare.git,worktrees/<sessionId>}` using
     per-call host-scoped `GIT_CONFIG_*` auth/TLS env vars from `GitHostService.resolveGitLabGitTransport`
     (leaving `.git/config` `origin` secret-free and keeping `SessionMeta.repoFullName` unset).
   - `apps/cli/src/lib/pr-poller/pr-poll-provider.ts` abstracts provider polling so the scheduler
     handles GitHub and GitLab targets without branching on provider transport details.
   - `apps/cli/src/commands/git-host.ts` exposes `lody git-host {list,discover,add,test,remove}` with
     `--token-stdin` so secrets never appear on `argv`.
4. **UI presentation, In-App MR Review & Managed Worktrees (`packages/components`)**
   - `packages/components/src/lib/git-host-presentation.tsx` defines the discriminated
     `GitHostPresentation` contract (`BrandIcon`, `getStatusVisual`, `formatNumber`,
     `formatShortRef`, `supportsInAppPrTab`) consumed by session badges, info chips, PR/MR link lists,
     sidebar rows, and the in-app review tab.
   - `packages/components/src/hooks/use-gitlab-mr-details.ts` and `use-gitlab-mr-diff.ts` drive
     `PrTabContainer`, `PrTabView`, and the session Info Bar over `machine/git-host-control` v2 for
     in-app MR review (Summary, Commits, Changes/Diff, Discussions, Reply, Resolve, Approve/Unapprove,
     Ready for review, Merge/Squash/Rebase, Close/Reopen, Delete branch, and live CI check runs).
   - `packages/components/src/hooks/use-gitlab-machine-repos.ts` feeds `UnifiedProjectSelectorView`
     and `chat-landing.tsx` so users can select a GitLab repository and branch directly on a machine
     without manually cloning it first.
   - `packages/components/src/components/settings/integrations-setting.tsx` presents a unified
     **Git integrations** page (`GitHub` + `GitLab` tabs) available in both cloud and local builds.
   - `packages/components/src/components/settings/machine-git-hosts.tsx` renders the per-machine
     **Detected on this machine** auto-discovery list (with one-click **Add**) alongside configured
     GitLab hosts using generation-fenced machine RPC state.

## Security & Credential Invariants

- Non-secret host metadata lives in `~/.lody/git-hosts.json`; tokens live separately in
  `~/.lody/git-host-credentials.json` with `0600` mode.
- Tokens are never written into Loro workspace/flock documents, never logged, and never transmitted
  to product cloud.
- Credential resolution in `auto` mode checks: stored PAT → configured custom `envVar` or
  `GITLAB_TOKEN` / `GL_TOKEN` (when `GITLAB_HOST` matches) → `glab` CLI config.
- Per-instance TLS overrides (`caFile`, `insecureSkipVerify`) are isolated to that host's undici
  dispatcher and never mutate process-global TLS state.
