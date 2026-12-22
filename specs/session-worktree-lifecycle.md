# Session worktree lifecycle

Status: draft
Translation: current

[中文](session-worktree-lifecycle.zh.md)

A user archives a Session that ran in its own worktree. Lody must eventually remove
that worktree directory from the machine that owns it, keep the branch so the Session
can be restored, and do so without any request, acknowledgement, or queue: the
archived state of the Session is the only input.

## Scenario

Alice runs three Sessions against her local project, each in a Lody-created worktree
under the Lody data directory. She archives two of them from her laptop while the
machine that owns the worktrees is asleep. When that machine's daemon is back and has
synced workspace metadata, it sees both Sessions are archived and removes their
worktree directories. Their branches remain. A week later Alice restores one Session;
its worktree is recreated from the preserved branch. She deletes the other; nothing
further happens on disk.

## Worktree creation

A Session's worktree is created when its first turn is dispatched, never while the
user is still writing a draft. Older daemons could create one for a draft and stop
before releasing it. If that Session never became durable, the worktree is removed.
If it did, the Session runs setup on the worktree before using it. The worktree is
rebuilt only when no Session ever adopted it and it targets a different repository or
base branch; an adopted worktree and its branch are never discarded, because resume
restores that branch. This does not change the archive and restore retention contract below.

## Git execution failure

A worktree Git operation owns its command until completion or awaited cleanup.
Startup, timeout, output/stream and unresolved release failures must remain
observable; they are not missing branches, default identity or successful
best-effort fetch. Force removal must not remove uncommitted files merely because
Git cannot start or its cleanup is unresolved. Completed Git exits remain distinct
from these infrastructure failures; their operation-specific classification belongs
to the manager. This revision does not provide Git rollback or a crash transaction.

Git invocations keep their ten-minute ceiling and bounded output. Credential-helper
probing has a five-second ceiling. Failure of this diagnostic can be recorded while
the original Git operation still fails, but an unreleased diagnostic process must
remain owned and reported. Cancellation/deadline completion waits for the existing
bounded tree cleanup; failure retains recovery ownership rather than claiming release.
The native command boundary does not yet give Promise session/setup/GC callers
end-to-end structured cancellation.

## Worktree observations

Inspection distinguishes a missing directory, a healthy clean/dirty worktree, and
a completed Git failure. Startup, timeout, filesystem and unresolved cleanup failures
remain errors. Listing must not report an incomplete successful result by hiding an
existing corrupt repository or unreadable root. Null HEAD represents a genuinely
unborn named branch, not arbitrary Git failure; detached commits still report their
commit. Listing keeps its directory-only policy and excludes symbolic-link entries
and unsafe Session names.

Inspection and listing share the mutation owner's repo lock. A cancelled queued
query cannot later acquire it. A running query keeps its lease until command cleanup
completes, including failure and interruption, so the successor cannot overlap that
cleanup. Internal information reads under a mutation's existing lock must not acquire
it again; same-context recursive lock acquisition still fails immediately. A bounded cleanup failure retains external process recovery ownership; file lease
release is not proof that the process has gone. These observations do not provide an atomic snapshot across commands or Git rollback.

## Local source preparation

Preparation of a local-project worktree validates its source before publishing new
metadata. Existing source metadata and user files remain untouched. A failed or
cancelled preparatory write must not publish partial metadata; an exclusive complete
publication preserves metadata installed by another writer. This guarantee does not
provide power-loss durability or rollback of persistent directories or Git changes.

The mutation caller owns the repo lease. The preparation owns only its temporary
metadata directory and awaits its release. Release waiting has a five-second ceiling;
a failure or timeout retains the uniquely owned path and bounded retry capability,
and prevents a successful preparation result even if publication already completed.
A filesystem operation submitted to the kernel can outlive local waiting; failed
release must not be described as confirmed deletion.

## Responsibilities

The daemon that owns a machine is the only actor that touches that machine's disk.
It reconciles the directory tree it created against Session state:

- The universe is the Lody-managed worktree tree: `<data>/repos/<repo>/worktrees/<session>`,
  plus no-project chat workdirs at `<data>/chats/<session>`.
  Each directory names the root Session that owns it. Nothing outside these managed trees is ever
  cleaned; a Session running directly in a user directory owns no worktree.
- A worktree directory is removed when its root Session is archived or deleted, or reclaimed
  after staying settled ([below](#settled-worktree-reclaim)). Child Tabs share
  the root's worktree and never decide its fate; archiving a Tab alone removes nothing.
- Chat workdirs also belong to the root Session and are shared by child Tabs. A deleted
  root removes its chat workdir recursively; an archived root removes it only if empty,
  retaining nonempty directories until deletion. Active and unknown owners are left alone.
  Chat cleanup waits for runtime release, runs no cleanup script, and performs no Git
  operations or branch recording. Read/removal failures are logged and retried with
  backoff without interrupting other cleanup; a missing chats root is normal, and a
  nonempty archived directory is retention, not failure.
- A directory whose Session is unknown is left alone. One machine may serve several
  workspaces, so an unknown directory may belong to a Session this daemon cannot see.
  Deleted Sessions are known: the workspace keeps a deletion marker, so deletion and
  "never heard of" are distinguishable.
- The daemon acts only after it has complete workspace metadata. Before that point it
  cannot tell a not-yet-synced Session from an archived one and must not guess.
- Removal backs up the state remaining after the configured cleanup script.
  Uncommitted, non-ignored changes are committed to the
  Session branch first. The branch is never deleted by archive, restore, or delete.
  Ignored files (build output, local environment files) can be discarded with the directory.
  This is a local commit, not a remote push or a full-directory backup. Files deleted or
  modified by the cleanup script before the commit are outside the backup guarantee.
  A failed backup commit prevents directory removal and is retried.
  A worktree whose repository cannot be resolved through git (the project directory
  is gone, or the repository is broken) is preserved and retried: there is nowhere to
  commit the backup, and the directory may hold the only copy of the work. A project
  registered as a subdirectory of a repository is owned by that repository.
- The branch name git reports at removal is written back to the Session, so a branch
  renamed in a terminal still restores.
- A configured cleanup script runs once, before the directory is removed. Its failure is
  reported to the user through the Session history and the daemon log; it does not
  prevent removal, and it does not run again once the directory is gone.
- Reconciliation is idempotent and repeatable. It runs when the daemon has synced
  metadata, when a Session's archived or deleted state changes, and periodically. A
  directory that fails to clean is retried later with backoff; no attempt is the last one.

## Settled worktree reclaim

Settled conversations are effectively archived but keep their full checkouts, which is what
fills a machine's disk. A root Session that stays settled (or idle, per the Status view) for
three days has its worktree reclaimed: the directory is removed, and the next turn recreates
it from the preserved branch exactly as restore does. Reclaim is not archive; nothing about
the conversation changes, and there is no backup commit because only clean worktrees qualify.

- The worktree is reclaimed only when nothing in it exists solely on this disk: no
  uncommitted or untracked changes (submodules included), no tracked file marked
  skip-worktree or assume-unchanged, no merge, rebase or similar operation in progress, a
  named branch checked out, no files in an uninitialized submodule's directory, and
  everything
  local refs or HEAD's reflog reach in every submodule Git directory, deinitialized ones included,
  already on one of its remotes (submodule Git data is removed with the worktree). A
  repository anywhere in the worktree, inside
  build-artifact directories too, keeps it, and so do a `git worktree lock` and an ignored
  SQLite database that is in use. Unpushed commits of the worktree's own branch
  are fine: the branch is kept.
- Settled artifact cleanup has removed build output by then. Every other gitignored file (for
  example `.env`, design artifacts, attachments, generated files) is copied beside the
  repository data first and put back when the next turn sets the recreated worktree up. If
  those files exceed 20 MB, or a submodule holds any (they would be restored before the
  submodule is checked out again), the worktree is not reclaimed.
- The configured cleanup script runs before removal; setup runs again on recreation, also when
  a child Tab's turn recreates its root's worktree. If the conversation wakes up after the
  cleanup script ran, the worktree stays and its next turn reruns setup.
- Whenever setup runs again in a single-repository worktree, after a reclaim or after artifact
  cleanup, the conversation's gitignored files win: they are copied first (up to 20 MB), are in
  place while the script runs, and are put back afterwards, so a script that writes a default
  `.env` does not replace the user's. Symbolic links are taken out while it runs, so it cannot
  write through one to a file elsewhere. Only a file Git now tracks and a database in use stay as
  they are. The version that loses is set aside beside the repository data, not dropped. An
  interrupted run keeps the copy for the next one, and the worktree is not reclaimed until then.
- The branch name Git reports is written back before removal; a failed write keeps the worktree.
- Pinned, child-Tab, running and project-group worktrees, and worktrees with an open terminal,
  are never reclaimed. A worktree found ineligible is inspected again later.
- The directory is moved away whole, immediately after a final check, and deleted afterwards. A
  turn, child Tab or terminal therefore either keeps the worktree or finds it gone and
  recreates it, and a failed deletion leaves disk to reclaim later, never a partial checkout.
  Before deletion, any file change since the clean check, such as a save from the file viewer
  or an external editor, moves the directory back and keeps the worktree. The copy of the
  gitignored files is what commits a reclaim: a directory moved away without one is moved back,
  also after a restart.
- When recreation fails, including restoring the kept files into a recreated checkout, the
  turn fails instead of running the agent in another directory; the next turn retries.
  Reading files or opening a terminal before the next turn reports that the workspace was
  reclaimed and that sending a message restores it.
- Archiving or deleting a reclaimed conversation discards its kept files, matching the archive
  rule for ignored files.
- Reclaim is deferrable housekeeping and yields to real work. A sweep reclaims nothing while
  any turn is running on the machine, the one-minute load average exceeds 70% of the CPU
  count, or memory pressure would trigger idle-session collection. Otherwise it handles the
  longest-settled worktrees first, inspecting at most 10 and reclaiming at most 3 per sweep,
  so a backlog drains over hours instead of in one burst. Archive removal and artifact
  cleanup are not limited this way.

## Operations

| Operation                                | Effect on disk                                                                                                                                  | Effect on branch |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Archive a root Session                   | Worktree removed after a backup commit                                                                                                          | Kept             |
| Restore an archived Session              | Worktree recreated from the branch                                                                                                              | Kept             |
| Delete an archived Session               | Nothing beyond archive; the deletion marker keeps the directory eligible for removal if archive cleanup had not converged                       | Kept             |
| Remove a local project                   | Its Sessions are archived, so their worktrees follow the archive rule; the optional immediate cleanup in the removal dialog only changes timing | Kept             |
| Settled root Session, three days         | Clean worktree removed; ignored non-artifact files kept aside; recreated on the next turn                                                       | Kept             |
| Archive/delete a no-project root Session | Archive removes only an empty chat workdir; delete removes it recursively                                                                       | None             |

Archiving still releases the Session's runtime promptly: the agent process, terminals,
presence, and preview tunnel are closed when the daemon observes the archived state.
This is separate from disk reconciliation and does not wait for it.

Machines that are no longer part of the workspace are out of scope: nothing can act on
their disk, and no other machine may try.

## Public retention contract

Archive is an explicit user action; a PR status change never archives a Session
(automatic PR archive was removed in [#1772](https://github.com/LodyAI/Lody/pull/1772)).
Public documentation must distinguish retained conversation history and local branches
from a managed working directory that can be removed before permanent Session deletion.
It must identify the ignored-file and cleanup-script boundaries and tell users to save
needed files outside the worktree before archive.

Restore recreates a missing worktree from the preserved branch when execution resumes;
setup runs again for that new directory. It does not recover discarded ignored files or
files removed by cleanup scripts. Recovery requires the owning repository and branch to
remain available; a removed local project must be registered again. Deleting a Session
deletes its conversation, but does not delete its local Git branch or backup commits.

An archived state can trigger worktree cleanup on the owning machine, including when
archive was initiated on another device.

Public documentation must also say that an idle settled conversation's clean worktree can be
reclaimed and is restored by its next message, and which ignored files survive that.

## What this replaces

Earlier revisions used durable per-machine command queues (an archive request and a
delete request with a payload) that the daemon consumed and acknowledged. A command
consumed with a wrong result was gone; the required data (the project root path) could
arrive after the command, and a transient read failure could acknowledge a cleanup that
never happened. State reconciliation removes the acknowledgement and the ordering
dependency: a directory that still exists is the only evidence that work remains.
Deletion no longer deletes branches, so it no longer needs a payload.

Existing queue entries written by older clients are discarded without processing;
their Sessions are covered by the archived or deleted state those clients also wrote.

## Unresolved

- Whether a deletion marker survives long-term metadata compaction is not established
  here. If it does not, a worktree whose archive cleanup never converged before the
  marker vanished would remain until removed manually.
- The local-project removal dialog still offers an immediate cleanup that skips dirty
  worktrees and reports them as kept. Under this contract those directories are removed
  later by the archive rule (after a backup commit), so the dialog's wording overstates
  what "kept" means. Simplifying that dialog is a separate change.
- A Session deleted before its archive cleanup converged runs no cleanup script: the
  script configuration and the history that would record the run are gone with the doc.

## Evidence

- Reported behavior: [#377](https://github.com/LodyAI/Lody/issues/377).
- Intended target set for archive, restore, and delete: [session relations](session-relations.md).
- Settled reclaim: [`worktree-reclaim.ts`](../apps/cli/src/session/worktree/worktree-reclaim.ts);
  local files across a rebuild: [`worktree-local-files.ts`](../apps/cli/src/session/worktree/worktree-local-files.ts).
- Reconciliation: [`worktree-gc.ts`](../apps/cli/src/session/worktree/worktree-gc.ts) and
  its wiring in [`message-handler.ts`](../apps/cli/src/lib/message-handler.ts).
- Removal with backup commit and preserved branch: [`worktree-manager.ts`](../apps/cli/src/session/worktree/worktree-manager.ts).
- Behavioral coverage: [`worktree-gc.test.ts`](../apps/cli/tests/worktree-gc.test.ts) and
  [`message-handler-terminal-cleanup.test.ts`](../apps/cli/tests/message-handler-terminal-cleanup.test.ts);
  reclaimed resume failure in [`session-manager.test.ts`](../apps/cli/src/session/session-manager.test.ts).
