import fs from 'fs';
import path from 'path';

import {
  clearWorktreeArtifactsCleaned,
  getWorktreeArtifactsCleanedMarkerPath,
  markWorktreeArtifactsCleaned,
  readGit,
} from './worktree-artifact-cleaner';
import {
  hasHeldFiles,
  heldFilesDir,
  holdLocalFiles,
  listCheckouts,
  listLocalFiles,
  splitNul,
  type LeftOutReason,
} from './worktree-local-files';

/**
 * Removes a settled Session's worktree when nothing in it exists only there; the next turn
 * recreates it from its branch and `rerunWorktreeSetup` puts its local files back.
 *
 * INVARIANTS (specs/session-worktree-lifecycle.md)
 * - The held copy is the commit point. A directory moved aside without one goes back to its
 *   place, here or, after a crash, in `recoverInterruptedReclaim`; with one it is trash.
 * - Turns, child Tabs and terminals register before they resolve the directory. No `await`
 *   may separate `owner.isInUse()` from the rename.
 * - When in doubt the worktree stays: every unknown is a retain reason or an error.
 */

export type ReclaimRetainReason =
  | LeftOutReason
  | 'missing'
  | 'files-owed'
  | 'detached-head'
  | 'dirty'
  | 'operation-in-progress'
  | 'locked'
  | 'hidden-local-changes'
  | 'submodule-unpublished'
  | 'submodule-files'
  | 'in-use'
  | 'changed-meanwhile';

type Retained = { kind: 'retained'; reason: ReclaimRetainReason };
type Inspection = Retained | { kind: 'eligible'; branchName: string; localFiles: string[] };
export type ReclaimOutcome = Retained | { kind: 'reclaimed'; branchName: string };

/** What the reclaim needs to know from, and tell, the conversation owning the worktree. */
export type ReclaimOwner = {
  /** Runs the configured cleanup script. */
  prepareRemoval: () => Promise<void>;
  /** Persists the branch the recreation must reattach; a failure keeps the worktree. */
  recordBranch: (branchName: string) => Promise<void>;
  isStillDormant: () => Promise<boolean>;
  /** Synchronous: a turn, child Tab or terminal is using or opening the directory. */
  isInUse: () => boolean;
};

const retained = (reason: ReclaimRetainReason): Retained => ({ kind: 'retained', reason });

const movedDir = (worktreePath: string): string => `${heldFilesDir(worktreePath)}.moved`;

/** The worktree was reclaimed and no turn has recreated it yet. */
export function isWorktreeReclaimed(worktreePath: string): boolean {
  return !fs.existsSync(worktreePath) && hasHeldFiles(worktreePath);
}

export async function reclaimWorktree(input: {
  worktreePath: string;
  owner: ReclaimOwner;
  withRepoLock: <T>(run: () => Promise<T>) => Promise<T>;
  /** Drops the Git registration and data of the directory, which is already gone. */
  unregister: () => Promise<void>;
}): Promise<ReclaimOutcome> {
  const { worktreePath, owner, withRepoLock } = input;
  const inspection = await withRepoLock(() => inspectWorktree(worktreePath));
  if (inspection.kind === 'retained') return inspection;

  // Whatever happens next, the cleanup script has run and setup has to run again.
  await markWorktreeArtifactsCleaned(worktreePath);
  await owner.prepareRemoval();

  return withRepoLock(async () => {
    if (!(await owner.isStillDormant())) return retained('in-use');
    // The marker's change time is this filesystem's own clock at the start of the inspection.
    await markWorktreeArtifactsCleaned(worktreePath);
    const marker = getWorktreeArtifactsCleanedMarkerPath(worktreePath);
    const sinceMs = (await fs.promises.lstat(marker)).ctimeMs;
    const inspected = await inspectWorktree(worktreePath);
    if (inspected.kind === 'retained') return inspected;
    await owner.recordBranch(inspected.branchName);
    const moved = movedDir(worktreePath);
    await fs.promises.rm(moved, { recursive: true, force: true });
    await fs.promises.mkdir(path.dirname(moved), { recursive: true });
    const dormant = await owner.isStillDormant();

    if (!dormant || owner.isInUse()) return retained('in-use');
    if (fs.statSync(worktreePath).mtimeMs >= sinceMs) return retained('changed-meanwhile');
    fs.renameSync(worktreePath, moved);
    try {
      // File saves and external editors register nowhere, but can no longer reach the path.
      if (await hasChangedSince(moved, sinceMs)) return retained('changed-meanwhile');
      await holdLocalFiles(worktreePath, inspected.localFiles, moved);
    } finally {
      recoverInterruptedReclaim(worktreePath);
    }

    await input.unregister();
    // Whatever cannot be deleted now is left to `cleanReclaimLeftovers`.
    await fs.promises.rm(moved, { recursive: true, force: true }).catch(() => undefined);
    return { kind: 'reclaimed', branchName: inspected.branchName };
  });
}

/** Moves back a directory whose reclaim stopped before its commit point. */
export function recoverInterruptedReclaim(worktreePath: string): boolean {
  const moved = movedDir(worktreePath);
  if (fs.existsSync(worktreePath) || hasHeldFiles(worktreePath) || !fs.existsSync(moved)) {
    return false;
  }
  fs.renameSync(moved, worktreePath);
  return true;
}

/**
 * Finishes an interrupted reclaim. With `discardFiles`, for an archived or deleted owner, it
 * also drops held files, matching the archive rule for ignored files. Only the workspace that
 * owns the Session may call this: another one's reclaim may be in progress.
 */
export async function cleanReclaimLeftovers(
  worktreePath: string,
  options: { discardFiles: boolean }
): Promise<void> {
  if (recoverInterruptedReclaim(worktreePath)) return;
  await fs.promises.rm(movedDir(worktreePath), { recursive: true, force: true });
  if (!options.discardFiles) return;
  const held = heldFilesDir(worktreePath);
  for (const name of await fs.promises.readdir(path.dirname(held))) {
    if (name !== path.basename(held) && !name.startsWith(`${path.basename(held)}.`)) continue;
    await fs.promises.rm(path.join(path.dirname(held), name), { recursive: true, force: true });
  }
  await clearWorktreeArtifactsCleaned(worktreePath);
}

const IN_PROGRESS_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
];

/**
 * Whether removing the worktree would lose anything. Settled artifact cleanup has already
 * removed build output, so every ignored file still here counts as the conversation's own.
 */
async function inspectWorktree(worktreePath: string): Promise<Inspection> {
  if (!fs.existsSync(worktreePath)) return retained('missing');
  if (hasHeldFiles(worktreePath)) return retained('files-owed');

  const git = async (...args: string[]) => (await readGit(worktreePath, args)).trim();
  // The full name: a short one becomes `heads/<name>` when a tag shares it.
  const head = await git('rev-parse', '--symbolic-full-name', 'HEAD');
  if (!head.startsWith('refs/heads/')) return retained('detached-head');
  const branchName = head.slice('refs/heads/'.length);
  if (await git('status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=none'))
    return retained('dirty');

  const gitDir = await git('rev-parse', '--absolute-git-dir');
  if (IN_PROGRESS_MARKERS.some((marker) => fs.existsSync(path.join(gitDir, marker)))) {
    return retained('operation-in-progress');
  }
  // `git worktree lock`: someone asked to keep it, and Git would refuse to unregister it.
  if (fs.existsSync(path.join(gitDir, 'locked'))) return retained('locked');

  // Submodule Git data goes with the worktree, deinitialized submodules included, so every
  // commit a ref, stash or reflog there still reaches has to be on a remote already.
  for (const moduleGitDir of await listModuleGitDirs(path.join(gitDir, 'modules'))) {
    const local = ['rev-list', '-n', '1', '--all', '--reflog', '--not', '--remotes'];
    if (await git(`--git-dir=${moduleGitDir}`, ...local)) return retained('submodule-unpublished');
  }

  const { checkouts, strays } = await listCheckouts(worktreePath);
  if (strays.length > 0) return retained('submodule-files');
  for (const checkout of checkouts) {
    // Skip-worktree (`S`) and assume-unchanged (lowercase) hide edits from `git status`.
    const tracked = await readGit(path.join(worktreePath, checkout), ['ls-files', '-z', '-v']);
    if (splitNul(tracked).some((line) => /^[Sa-z]/.test(line))) {
      return retained('hidden-local-changes');
    }
  }

  const { paths, leftOut } = await listLocalFiles(worktreePath, checkouts);
  const [reason] = leftOut;
  if (reason) return retained(reason);
  // They would be put back before the submodule is checked out again, and block that.
  const submodules = checkouts.filter(Boolean);
  if (paths.some((file) => submodules.some((submodule) => file.startsWith(`${submodule}/`)))) {
    return retained('submodule-files');
  }
  return { kind: 'eligible', branchName, localFiles: paths };
}

/** Every Git directory under `<git-dir>/modules`, nested submodules included. */
async function listModuleGitDirs(modulesDir: string): Promise<string[]> {
  if (!fs.existsSync(modulesDir)) return [];
  const found: string[] = [];
  for (const entry of await fs.promises.readdir(modulesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(modulesDir, entry.name);
    if (fs.existsSync(path.join(dir, 'HEAD'))) {
      found.push(dir, ...(await listModuleGitDirs(path.join(dir, 'modules'))));
    } else {
      found.push(...(await listModuleGitDirs(dir)));
    }
  }
  return found;
}

/**
 * Whether anything below `dir` changed at or after `sinceMs`. Change times catch every writer.
 * `dir` itself is not compared, because moving it updates its own.
 */
async function hasChangedSince(dir: string, sinceMs: number): Promise<boolean> {
  for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if ((await fs.promises.lstat(absolute)).ctimeMs >= sinceMs) return true;
    if (entry.isDirectory() && (await hasChangedSince(absolute, sinceMs))) return true;
  }
  return false;
}
