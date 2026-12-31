# Machine-Scoped Git Hosts (`src/lib/git-hosts/`)

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Machine-local persistence, credential resolution, auto-discovery, and TLS-aware
GitLab API transport for `gitlab.com` and self-hosted GitLab instances.
Cross-module architecture lives in
[git-hosts architecture](../../../../../.agents/docs/git-hosts.md).

## Public surface

External callers import only from `index.ts` (`GitHostService`,
`getDefaultGitHostService`, `disposeDefaultGitHostService`,
`handleMachineGitHostControl`, and public types). Keep `GitHostStore` and
`GitLabTransport` private behind `GitHostService`; do not re-export internal
helpers or create cycles between `service.ts`, `host-store.ts`, `discovery.ts`,
and `gitlab-transport.ts`.

## Invariants

- **Secrets stay strictly machine-local and write-only.** Persist non-secret host
  metadata in `~/.lody/git-hosts.json` and personal access tokens separately in
  `~/.lody/git-host-credentials.json` with `0600` permissions via
  `writePrivateCredentialFile`. Never write tokens into Loro documents, log
  output, product-cloud requests, or `machine/git-host-control` responses.
  `listDescriptors()` must never read `git-host-credentials.json`.
- **No product-cloud coupling.** GitLab and self-hosted Git hosts execute
  directly from the machine daemon and never depend on `CloudPort` or hosted
  GitHub webhook association; local-only and cloud builds behave identically.
- **Per-instance TLS isolation, proxy preservation, and Effect Scope disposal.**
  Isolate custom `caFile` bundles and `insecureSkipVerify` to per-instance undici
  `Agent` / `ProxyAgent` dispatchers (honoring `resolveProxyUrl` so custom TLS
  never bypasses corporate proxies), keyed by `(caFile, mtimeMs, insecureSkipVerify)`
  with `statSync` before reading PEM files; never mutate process-global TLS
  settings. Each cached dispatcher is owned by a forked Effect v4 `Scope` with a
  bounded `close()` → `destroy()` finalizer so `dispose()` is idempotent,
  race-safe, and never hangs on stalled sockets. Clear an instance's cached
  dispatcher and fallback state on `upsertInstance` and `removeInstance`. Every
  `GitHostService` owner must call `dispose()` on shutdown
  (`LodyFleet.finishGlobalShutdownOnce()`, `runOneShotCommand` in `lody git-host`,
  and tests).
- **Scoped GraphQL → REST v4 and `/diffs` → `/changes` fallbacks.** Latch REST
  v4 fallback per instance only on GraphQL schema incompatibility or disabled
  endpoints (`404`/`405`), never on transient `403`, `429`, or network failures.
  Similarly, `fetchGitLabMrChanges` paginates `/diffs` (and single-commit `/diff`)
  via `x-next-page` with a single bounded downgrade from `per_page=100` to
  `per_page=20` on HTTP `500`, falls back from `/diffs` to legacy `/changes`
  strictly on `GitLabHttpError` `404`/`405`, routes all interactive MR RPCs through
  `GitLabTransport.restJson`/`restRaw` on the interactive semaphore lane
  (isolated from background PR polling), and ensures optional sub-requests
  (`optionalRestJson`) always rethrow `401` so `withAuthedGitLab`
  invalidates expired tokens.
- **Canonical protocol classifiers.** `classifyGitLabCiStatus`,
  `classifyGitLabMergeability`, `classifyGitLabVersionResponse`, and
  `parseNextPageHeader` in `gitlab-protocol.ts` are the single zero-I/O source
  of truth for polling, connection fingerprinting, and MR review; do not
  duplicate GitLab status switches or header/fingerprint parsing in transport
  or MR API modules. `GitLabConnectionTestResult` enforces mutually exclusive
  `'tls-error' | 'not-gitlab' | 'network-or-http'` unreachable reasons via its
  discriminated union.
- **Stable non-secret credential scopes.** Derive `credentialScope` from
  instance identity and `/api/v4/user` numeric ID (`gitlab:<id>:user:<uid>` or
  `gitlab:<id>:unidentified`) with a single `gitlab:` prefix, never from token
  bytes; `/api/v4/user` failures must degrade to `:unidentified` rather than
  treating the token as unusable.
- **Bounded discovery probes and GitLab fingerprinting.** Candidate discovery
  skips known non-GitLab public hosts via `isSkippedNonGitLabHost` (GitHub,
  Bitbucket, Azure DevOps, Codeup, Gitee, Coding, Codeberg, Gitea, SourceHut),
  resolves scheme-less SSH inputs (`~/.ssh/config` and SSH/SCP remotes) against
  already-configured instances (by base hostname and `sshHosts`) and explicit-URL
  candidates (`glab`, `GITLAB_HOST`, HTTP/HTTPS remotes) before defaulting to
  `https://`, enforces both a per-probe timeout and an overall `AbortSignal`
  deadline well under the 35 s machine RPC timeout, classifies TLS failures via
  structured error codes before message heuristics, requires
  `classifyGitLabVersionResponse` to confirm a GitLab `/api/v4/version`
  fingerprint before reporting `gitlab-auth-required`, and drops unconfigured
  inferred (`SOURCE_CONFIDENCE`) candidates whose probe returns
  `reason: 'not-gitlab'`.
- **Secret-free managed worktree remotes.** `resolveGitLabGitTransport` must keep
  the Git `origin` clone URL free of embedded credentials and return host-scoped
  `(key, value)` config entries applied via `appendGitConfigEnvOverlay` (never
  clobbering existing `GIT_CONFIG_*` env vars, never stored on globally cached
  `WorktreeManager` instances or in `.git/config`). Managed GitLab repo IDs must
  match `GITLAB_REPO_ID_RE` (`assertSafeRepoId` rejects traversal/control chars).
  Never set `SessionMeta.repoFullName` for `project.kind === 'gitlab'`.
- **Capability-gated v2/v3/v4 RPC payloads.** M2 MR review and M3 repository/branch
  actions require `gitHostControl >= 2` and use sealed RPC envelopes
  (`MachineGitHostRequestSecretEnvelopeSchema` /
  `MachineGitHostResultSecretEnvelopeSchema`) with application-level diff size
  caps in `gitlab-mr-api.ts`. Read-only PR/MR listing (`list-github-prs`,
  `list-gitlab-mrs`) requires `gitHostControl >= 3`; owner-only read-only GitHub PR
  details/diff (`github-pr-get-details`, `github-pr-get-changes`,
  `github-pr-get-file-content`) requires `gitHostControl >= 4`. Every GitHub `gh`
  control action uses the machine owner's ambient `gh` credentials and must fail
  closed unless the trusted ingress explicitly verified local IPC or E2EE
  machine-owner authority.
