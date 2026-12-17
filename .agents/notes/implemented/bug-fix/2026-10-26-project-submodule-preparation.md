# Project submodule preparation must distinguish incomplete repositories

Status: implemented
Type: bug-fix
Translation: current

[中文](2026-10-26-project-submodule-preparation.zh.md)

## Abstract

Project startup previously treated every local repository as a complete object
reference and every `.gitmodules` path as an existing submodule. Valid partial
clones and residual configuration could therefore stop a conversation before its
agent started. The fix limits object borrowing to supported source layouts and
initializes actual index gitlinks. Archive now distinguishes unmaterialized empty
members from independent checkouts, preserves gitlinks for restoration and retains
unknown content. This is a source change; it does not deploy or restart the app.

## Responsibility and evidence

This note is partially superseded by the
[lazy unselected-submodule decision](../simplification/2026-12-17-lazy-project-unselected-submodules.md):
`initializeMissingProjectSubmodules`, `findProjectSubmoduleReference`, and eager
initialization/object-borrowing for unselected descendants have since been removed in
favor of on-demand agent initialization. The `canReferenceProjectRepository` guards for
partial clones, shallow copies, and linked worktrees, as well as unmaterialized-submodule
archive and restore guarantees, remain active for configured submodule Members.

The owning design is the [Project group decision](../../proposed/architecture/2026-10-16-multi-repo-projects.md).
Source was inspected at `274d74a724de7bfb42c6ff0685c52c0abce7d487` and the
installed desktop implementation was checked for the same command construction.
Captured conversations and machine records are excluded from this note.

### Partial clones are not complete object references

`checkoutProjectSubmodule` in
[`project-submodules.ts`](../../../../apps/cli/src/session/worktree/project-submodules.ts)
previously added `--reference <repositoryPath> --dissociate` whenever `options.local` was true.
`materializeProjectSubmodule` in
[`worktree-manager.ts`](../../../../apps/cli/src/session/worktree/worktree-manager.ts)
derived that boolean from `source.kind === 'local-shared'`, without inspecting
promisor configuration or object completeness. Commit
`b4c39aabfe10550192fb7f1fe3382998ac5ad781` introduced this optimization.

A repository with `remote.origin.promisor=true` and
`remote.origin.partialclonefilter=blob:none` is a valid local copy with missing
objects. Lending its objects to an ordinary clone does not transfer its promisor
configuration. `--dissociate` only removes the dependency after a successful clone;
it does not make an incomplete reference complete before transfer and repacking.
See Git's [clone](https://git-scm.com/docs/git-clone) and
[partial-clone](https://git-scm.com/docs/partial-clone) documentation.

Synthetic local Git experiments compare no reference, a complete reference and a
blobless reference. A seeded text history is partially cloned without checkout;
the remote then receives ten more commits with shrinking text versions and is
repacked normally with `git gc --aggressive`. The same parent gitlink and native
Git command are used in all cases; file transport requires no network or broker.

| Reference | Submodule update | Integrity check |
| --- | --- | --- |
| None | Exit 0 | `fsck --full` exits 0 |
| Complete local copy | Exit 0 | `fsck --full` exits 0 |
| `blob:none` local copy | Both clone attempts fail with `pack has 10 unresolved deltas` and `invalid index-pack output` | Checkout never completes |

When reference and remote have the same tip, the incomplete reference instead
fails during dissociation with missing-blob/repack errors. Both cases establish
that the unconditional optimization changes successful checkout into failure.
The delta-pack case matches the reported error mechanism without relying on a
real server, proxy, concurrent Git command or damaged source repository.

### Configuration entries are not gitlinks

`initializeMissingProjectSubmodules` previously read paths from `.gitmodules`, checked for a
child `.git`, and passed every missing path explicitly to `git submodule update`.
It never intersected the configuration with actual `160000` entries in the Git
index. A synthetic repository with a residual `protocol` entry and no corresponding
gitlink reproduces exit 1 and `pathspec 'protocol' did not match any file(s) known
to git`. The Project materializer awaits this operation before starting ACP, so
the failure stops the whole conversation.

### Empty directories are not initialized checkouts

[`project-worktree-archive.ts`](../../../../apps/cli/src/session/worktree/project-worktree-archive.ts)
previously checked directory existence and containment before backing up selected submodules.
It did not establish that the directory itself was a Git checkout. After clone
failure, the directory can exist without `.git`. The first backup command,
`symbolic-ref`, discovers the parent repository and reads its branch; the next
`add -A` fails with `in unpopulated submodule`. A synthetic parent/submodule fixture
reproduces both observations. Repeating GC repeats the same failure rather than
recovering the incomplete startup.

## Repair and ownership

- Skip object borrowing for partial clones, shallow clones and linked worktrees.
  Inspect any promisor remote and legacy partial-clone configuration through the
  existing native Git capability. Keep ordinary clone behavior rather
  than hydrating or rewriting the user's source repository. A broader check for
  incomplete alternate chains can be considered separately; do not call every
  repository corruption a supported partial clone.
- Initialize only actual submodule gitlinks. Ignore residual configuration entries
  without swallowing fetch, authentication or checkout errors for real submodules.
- Before backup, establish that each member is its own checkout. Distinguish a
  never-materialized empty directory from an unknown directory containing work;
  do not delete or back up unknown content through parent Git discovery.
- A missing child must retain a real parent index gitlink before it can be treated
  as unmaterialized. Recreate its empty placeholder within verified group paths
  before parent backup, so `git add -A` cannot accidentally commit removal of the
  gitlink. Explicit index removal and escaped ancestors remain errors.

The trigger is local source inspection, member initialization or archived-owner
cleanup. The existing Project owner retains its lease until all started mutations
settle; native Git commands keep their process scopes and failure Causes. No new
owner, global fence, retry loop, credential fallback or automatic replay is added.
Absent members with saved branches still verify their durable store before cleanup;
unknown nonempty or incomplete checkouts retain the group for inspection. Successful
archive publishes branch receipts before deinitialization, and restoration reuses
those receipts and parent gitlinks.

The reference check extends an existing native Effect workflow. Manager mutation,
setup and GC still have unfinished Promise dependencies in the migration ledger,
so this fix keeps their existing owner and registered Legacy Git boundary. It does
not claim a broader lifecycle migration or change its dependency ledger.

## Object reuse for unselected descendants (removed)

> Superseded by [lazy unselected-submodule decision](../simplification/2026-12-17-lazy-project-unselected-submodules.md):
> unselected submodules are no longer initialized during Project materialization. The
> historical rationale below records how object borrowing worked before removal.

Unselected submodules used ordinary recursive clone even when the local parent
already contained complete copies. The same `--reference` / `--dissociate`
optimization now applies to those corresponding source paths, with the existing
remote and gitlink remaining authoritative. No local URL replaces the clone
remote. A candidate must be an independent checkout of the same repository,
without symlink traversal, promisor configuration, shallow history or alternates.
An unavailable or unsupported optional source skips the optimization; command
infrastructure and mixed failure Causes still propagate. A clone failure remains
a preparation failure, with completed checkouts retained for a later retry.

Each reference applies only to its repository. Initialization descends after the
parent has dissociated, and leaves populated checkouts at their existing HEAD.
This also resumes missing descendants after an earlier failure. Selected Members
are excluded from their parent's traversal because their own manager retains
credentials and mutation ownership. Unsupported missing siblings keep Git's
four-job recursive update. Reference-backed siblings remain serialized to avoid
concurrent mutation of parent Git configuration.

Direct local clones with hardlinked objects were rejected: the requested benefit
does not justify adding a second long-lived object-sharing model to this path.
The chosen optimization preserves independent object storage after creation and
ordinary remote fetching when local objects are insufficient. It does not promise
offline operation or a fixed startup duration. Source deletion or concurrent GC
*during* borrowing can still fail initialization; no source-wide lock or destructive
automatic cleanup is introduced. Existing Project ownership drains started work,
and retries inspect retained checkouts rather than resetting them.

The real-Git regression in
[`workspace-git-service.test.ts`](../../../../apps/cli/src/session/workspace-git-service.test.ts)
allows remote ref advertisement but rejects object-pack transfer, proving that
complete local objects actually avoid the transfer. It exercises a failed nested
initialization and retry, then removes the source stores and checks the resulting
repositories. Unsupported source layouts retain ordinary clone behavior.

## Validation and limits

The owning real-Git suite now covers partial-source checkout without hydration,
linked/shallow sources, stale configuration beside a real submodule, failed clone
archive and restore, missing backup receipts, incomplete checkouts, unknown content,
explicit gitlink removal and escaped ancestors. Replacing the three production
files with the pre-fix source makes the four primary regression cases fail with
their respective Git errors. The owning suite uses synthetic local repositories and does not depend on live
remotes or timing thresholds. Performance varies with available local objects,
remote negotiation and repacking; the tests establish behavior rather than a
startup-time guarantee. Desktop acceptance and concurrent source-GC recovery are
not established by these fixtures.
