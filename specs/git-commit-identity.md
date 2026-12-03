# Git commit identity

Status: draft
Translation: current

[中文](git-commit-identity.zh.md)

Lody resolves the host Session Git commit identity for every turn from the requester's
per-member workspace preference and machine ownership. Git commit identity is independent
of GitHub's "Act as you" setting, which governs GitHub API operations (PRs, comments,
merges, and push credentials) only.

Each workspace member may configure their own Git commit identity preference in the
workspace Flock (`['gitId', userId]`, synced through Loro Streams across local, plaintext
cloud, and encrypted workspaces):

- **Identity mode**:
  - `auto` (default): prefers the requester's linked GitHub anonymous commit address
    `<id>+<login>@users.noreply.github.com` (minimizing unintended personal-email exposure and
    GitHub `GH007` push rejections), then falls back to their Lody account name and email;
  - `github_noreply`: strictly uses the requester's canonical GitHub anonymous commit address
    `<id>+<login>@users.noreply.github.com` (never falls back to their real account email);
  - `account`: uses the requester's Lody account name and email (falling back to their linked
    GitHub noreply address only when their stored account email is missing or synthetic);
  - `custom`: an explicit Git author/committer name and email configured by the member.
- **Override on my machines** (`overrideMyMachine`, default `false`): controls whether the
  configured Lody identity replaces native Git configuration on machines owned by the
  requester.

Resolution precedence:

- **On the requester's own machine** (`requesterUserId === machineOwnerUserId`):
  - When `overrideMyMachine` is `false` (default):
    1. repository/worktree Git config in the session workdir (excluding Lody-managed shared
       GitHub clones under `<data dir>/repos/<repoId>/bare.git`, where agents can write);
    2. the owner's other native Git config in the workdir (process env, user-level
       `~/.gitconfig` / XDG config, conditional includes);
    3. the requester's configured Lody identity (default `auto`: GitHub noreply → Lody account);
    4. the neutral `LodyAI <agent@lody.ai>` fallback.
  - When `overrideMyMachine` is `true`:
    1. the requester's configured Lody identity (exported via environment variables so it
       overrides both host and repository Git config);
    2. only if that configured identity is unavailable, fall back to the owner's native Git
       identity, then `LodyAI <agent@lody.ai>`.
- **On another member's or team shared machine** (`requesterUserId !== machineOwnerUserId`):
  - Never reads or inherits any Git identity configured on the target machine.
  - Always exports the requester's configured Lody identity (default `auto`: GitHub noreply →
    Lody account), or falls back to `LodyAI <agent@lody.ai>` if unavailable.

Lody exports `GIT_AUTHOR_*` and `GIT_COMMITTER_*` only when it has decided an explicit
identity (override, fallback, non-owner turn, or replacement of an untrusted shared-clone
repository identity). Otherwise the owner's own Git setup is left to Git so repository,
worktree, conditional include, and user-level configuration keep working as in a plain
`git commit`.

**Trust boundary**: WorkspaceFlock is a workspace-scoped CRDT shared among authenticated
members of the same workspace (the same trust model used for workspace MCP servers, Agent
Roles, and session history). Clients write only to the signed-in user's own `['gitId', userId]`
row, and readers strictly validate and sanitize decoded fields (discarding malformed rows or
incomplete `custom` entries back to the default). Per-writer cryptographic row ACLs inside
WorkspaceFlock are explicitly out of scope; workspace membership itself is the write boundary
(with E2EE authenticating members at the encrypted workspace layer).

Both the WorkspaceFlock preference read and on-demand cloud account-profile lookups are bounded
to 3 seconds each so storage or cloud latency never blocks a turn. Cloud account lookups are
skipped when the owner's machine already supplies a usable Git identity (`overrideMyMachine:
false`) or when `mode` is `custom`, and are backed by a 5-minute TTL cache with
stale-while-error reuse. In local-only desktop/CLI builds, synthetic local account placeholders
(`local@lody.local`) are ignored and no cloud I/O is performed.

Users configure this preference in **Settings → Preferences → Advanced → Git commit identity** or via
`lody git-identity show|set|reset`. Changing requester or Git identity updates host Session
configuration without restarting running ACP processes or sandboxes; existing ACP processes
retain their launch environment until restarted.

## Evidence

- Shared schema and compact WorkspaceFlock row (`['gitId', userId]`):
  `packages/shared/src/git-commit-identity.ts`, `packages/shared/src/workspace-flock.ts`
- Host identity resolution and bounded lookup:
  `apps/cli/src/session/git-identity.ts`, `apps/cli/src/session/git-identity-policy.ts`,
  `apps/cli/src/session/session-manager.ts`, `apps/cli/src/session/session-execution-service.ts`,
  `apps/cli/src/lib/workspace-git-identity-store.ts`
- CLI and Settings UI:
  `apps/cli/src/commands/git-identity.ts`,
  `packages/components/src/components/settings/git-commit-identity-setting.tsx`
- Earlier background on native owner probing and shared-clone isolation:
  [native identity note](../.agents/notes/implemented/bug-fix/2026-11-16-native-owner-git-identity.md)
