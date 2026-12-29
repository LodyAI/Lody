# Fetch the selected branch before cutting a local-project worktree

Status: implemented
Translation: current

[中文](2026-12-01-local-worktree-base-fetch.zh.md)

## Abstract

A worktree on a local project was cut from whatever refs the user's repository
already held. Choosing `release` therefore missed commits teammates had pushed since
the user last fetched, and users had to pull and start again
([#3662](https://github.com/LodyAI/Lody/pull/3662)). `WorktreeManager.createWorktree`
now fetches only the selected branch before a fresh cut, and starts from whichever
of the local branch and its remote contains the other. Divergence keeps the local
branch, and an explicitly selected remote branch is used as chosen. Any Git failure
keeps the old start point, so the refresh never fails a start; the conversation says
whenever the sides differ or the refresh failed. The fetch adds up to 30 seconds of
network wait under the per-repository worktree lock.

## Decision

- The refresh runs inside the fresh-cut branch of `createWorktree`, like the GitHub
  source's fetch. Single Sessions, a recreated shared parent worktree and Project group
  members all pass through it. An existing worktree, a restored branch, a fork's exact
  start point and an unselected `HEAD` base never fetch.
- `refreshLocalProjectWorktreeBaseAtRootPath` (`packages/shared/src/node/local-project.ts`)
  owns fetch, comparison and failure classification. It fetches
  `+refs/heads/<b>:refs/remotes/<r>/<b>` with `--refmap=` and `--`, no tags, no
  submodule recursion and no auto gc, so only that remote-tracking ref can move.
- The caller persists the returned base where its Session or Project member records
  one, and only when it changed. A retried start keeps the base the first attempt
  recorded.
- Notices go through the existing `SessionManager` `onAgentWarning` event. Their
  `source` values are the shared `LOCAL_WORKTREE_BASE_WARNING_SOURCES`, and the view's
  copy is a `Record` over them. The notice also carries the start ref as `branch`.
- The conversation shows that ref as a quiet dashed origin line above its first
  turn, next to the fork-origin notice, rather than as a warning after the turn.
  Older notices without `branch` fall back to `sessionMeta.baseBranch`.

## Alternatives

- **Fast-forward or pull the user's branch.** Rejected: Lody must not move user
  branches or the checkout of the user's own repository. Only remote-tracking refs move.
- **Refresh in the Session start path.** This was the first version. Project group
  members bypass that path, and a retried start whose worktree already existed fetched
  again and could record a base it had not cut from.
- **Fetch before taking the repository lock.** This would keep concurrent cuts from
  waiting on each other's fetch. It is deferred: the base is resolved under the lock,
  and the GitHub source already fetches under it without any time bound.
- **Compare an explicit remote selection like a local one.** The product owner chose
  to honor the selection and only report local commits it leaves out.

## Blast radius

| Question      | Answer                                                                                                                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Trigger       | Offline machines, credential prompts, VPN or captive portals, a deleted remote, and slow `rev-list` on large repositories. All are expected.                                                                                                                       |
| Spread        | Every typed Git failure becomes `fetch-failed` or `no-upstream`, and the cut proceeds from the selected base. Only defects and interruption, such as an unreleased fetch process, propagate.                                                                       |
| Recovery      | No retained state. The next fresh cut fetches again.                                                                                                                                                                                                               |
| Base behavior | Previously no network I/O happened for local projects. The new cost is at most 30 seconds per fresh cut, inside the repository lock, whose acquisition timeout is 120 seconds. Several cuts on one project with a hanging remote can make a later waiter time out. |
| Hazard        | `runCommand` ends the fetch process tree on timeout. A failed release is a defect that the recovery deliberately does not swallow.                                                                                                                                 |
| Dependencies  | The fetch uses the user's own Git credentials; no Lody broker is involved.                                                                                                                                                                                         |
| Results       | The outcome is a conversation notice. It never blocks the start, and a lost notice loses no data.                                                                                                                                                                  |

## Verification

- `packages/shared/tests/local-project.test.ts` uses real repositories with a teammate
  clone. It covers every outcome, the refspec that maps onto a local branch, an
  unreachable remote and a removed remote.
- `apps/cli/tests/worktree-manager.create.test.ts` covers a fresh cut from the fetched
  remote, and a retry against the existing worktree that neither fetches nor reports.
- `apps/cli/src/session/session-manager.test.ts` covers the persisted base, the
  notice, and a restore without fetching. `workspace-git-service-projects.test.ts`
  covers a Project group member.
- No automated test covers a fetch timeout or a release failure beside it.
