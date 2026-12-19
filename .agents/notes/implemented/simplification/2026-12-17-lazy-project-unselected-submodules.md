# Leave unselected project submodules uninitialized until an agent requests them

Status: implemented
Type: simplification
Translation: current

[中文](2026-12-17-lazy-project-unselected-submodules.zh.md)

## Abstract

Multi-repository Project materialization previously ended with a trailing
`initializeMissingProjectSubmodules` pass that ran `git submodule update --init --recursive`
across every submodule not configured as a Member. That stalled or failed session startup
whenever a repository declared heavy, optional, or inaccessible submodules that the task did
not need. Materialization now initializes only explicitly configured submodule Members
non-recursively under their own credentials, leaving unselected submodules uninitialized for
on-demand agent fetching. During archive, materialized members deinitialize deepest-first so
clean nested submodules added dynamically by an agent do not block parent teardown, while
unsaved commits in unselected submodules continue to block archive.

## Decision

- `materializeProjectGroup` in
  [`project-worktrees.ts`](../../../../apps/cli/src/session/worktree/project-worktrees.ts)
  no longer emits `{ step: 'submodules' }` or invokes `initializeMissingProjectSubmodules`.
  Only configured root Members (`createWorktree`), configured submodule Members
  (`materializeProjectSubmodule`, which already runs non-recursively), and non-Git members
  materialize at startup.
- `initializeMissingProjectSubmodules` and `initializeProjectSubmodulesLocked` in
  [`worktree-manager.ts`](../../../../apps/cli/src/session/worktree/worktree-manager.ts), along
  with `findProjectSubmoduleReference` in
  [`project-submodules.ts`](../../../../apps/cli/src/session/worktree/project-submodules.ts) and
  [`git-execution-legacy.ts`](../../../../apps/cli/src/session/worktree/git-execution-legacy.ts),
  are removed.
- `archiveProjectGroup` in
  [`project-worktree-archive.ts`](../../../../apps/cli/src/session/worktree/project-worktree-archive.ts)
  retains its `git submodule status --recursive` unsaved-commit check and deinitializes all
  materialized Git members deepest-first (`git submodule deinit --all`), so any unselected
  submodule initialized dynamically inside either a root or a submodule Member is torn down
  cleanly before removing root worktrees.
- `{ step: 'submodules' }` remains in `ProjectPreparationProgress` and
  `ProjectPreparationProgressSchema` in
  [`workspace-project.ts`](../../../../packages/shared/src/workspace-project.ts) (along with its
  client UI copy) for wire compatibility with older daemons.

This reverses the eager unselected-submodule initialization path and local object-borrowing
machinery (`findProjectSubmoduleReference`) recorded in the
[submodule preparation decision](../bug-fix/2026-10-26-project-submodule-preparation.md) and
the original [Project group decision](../../proposed/architecture/2026-10-16-multi-repo-projects.md).
The partial-clone, shallow-copy, and linked-worktree reference guards (`canReferenceProjectRepository`)
and unmaterialized-submodule archive/restore guarantees remain active for configured submodule
Members.

## Alternatives considered

- **Keep eager initialization with a Project-level flag or skip-on-failure:** Rejected because
  most tasks do not touch unselected submodules, agents already know how to initialize needed
  submodules with `git submodule update --init` (including the one-time HTTPS rewrite guidance
  for GitHub sessions), and silently ignoring startup clone failures would hide real errors for
  configured Members.

## Trade-offs and consequences

- Project startup is faster and resilient to large, optional, or inaccessible non-Member
  submodules and stale `.gitmodules` entries.
- If a task requires an unselected submodule, the agent pays the fetch cost on demand during
  its turn instead of before ACP initialization; setup hooks on a root or submodule Member
  can no longer assume unselected submodules are already populated unless the setup script
  initializes what it needs.

## Verification

- [`workspace-git-service-access.test.ts`](../../../../apps/cli/src/session/workspace-git-service-access.test.ts)
  verifies that selected nested submodule Members materialize in parent-first order while
  unselected siblings and nested leaves remain uninitialized and no `submodules` progress step
  is emitted.
- [`workspace-git-service-archive.test.ts`](../../../../apps/cli/src/session/workspace-git-service-archive.test.ts)
  uses synthetic local Git repositories to verify materialization and archive/restore with
  uninitialized submodules and stale `.gitmodules` entries, on-demand agent initialization,
  preservation of unsaved commits in agent-initialized unselected submodules, and deepest-first
  deinitialization of clean nested unselected submodules.
- Unverified: live GitHub remote fetches and desktop end-to-end UI flows.
