import fs from 'fs';
import path from 'path';

import { rethrowWorktreeGitInfrastructureFailure } from './git-execution-legacy';
import { containsNestedGitRepo, DEFAULT_ARTIFACT_DIR_NAMES } from './worktree-artifact-cleaner';

/**
 * Dormant worktree reclaim: a settled Session's clean worktree is removed and recreated
 * from its preserved branch on the next turn. Gitignored files outside build-artifact
 * directories are copied aside first and put back when the worktree is recreated.
 * Contract: specs/session-worktree-lifecycle.md.
 */

/** Gitignored files kept across a reclaim may total at most this; more keeps the worktree. */
export const RECLAIM_KEPT_BYTES_LIMIT = 20 * 1024 * 1024;

const MANIFEST_FILE = 'manifest.json';
const FILES_DIR = 'files';
const MANIFEST_VERSION = 1;

export type ReclaimRetainReason =
  | 'detached-head'
  | 'dirty'
  | 'operation-in-progress'
  | 'submodule-unpublished'
  | 'submodule-kept-files'
  | 'hidden-local-changes'
  | 'nested-repository'
  | 'kept-files-over-limit'
  | 'kept-files-pending';

type KeptEntry =
  | { path: string; type: 'file'; mode: number; size: number }
  | { path: string; type: 'symlink'; target: string };

type ReclaimManifest = {
  version: typeof MANIFEST_VERSION;
  branchName: string;
  reclaimedAt: number;
  entries: KeptEntry[];
};

export type DormantWorktreeInspection =
  | { eligible: true; branchName: string; entries: KeptEntry[]; keptBytes: number }
  | { eligible: false; reason: ReclaimRetainReason };

/** Runs git in `cwd`; resolves trimmed stdout, rejects on a non-zero exit. */
export type ReclaimGitRunner = (args: string[], cwd: string) => Promise<string>;

/** `<repoDir>/reclaimed/<sessionId>`, beside the `artifact-cleaned` marker. */
export function getReclaimedFilesDir(worktreePath: string): string {
  const resolved = path.resolve(worktreePath);
  return path.join(path.dirname(path.dirname(resolved)), 'reclaimed', path.basename(resolved));
}

/** The worktree was reclaimed and has not been recreated yet. */
export function hasReclaimedFiles(worktreePath: string): boolean {
  return fs.existsSync(path.join(getReclaimedFilesDir(worktreePath), MANIFEST_FILE));
}

const gitSucceeds = async (
  runGit: ReclaimGitRunner,
  args: string[],
  cwd: string
): Promise<string | null> => {
  try {
    return await runGit(args, cwd);
  } catch (error) {
    rethrowWorktreeGitInfrastructureFailure(error);
    return null;
  }
};

const splitNul = (output: string): string[] =>
  output.split('\0').filter((entry) => entry.length > 0);

const IN_PROGRESS_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
];

const isArtifactPath = (relativePath: string): boolean =>
  relativePath.split('/').some((segment) => DEFAULT_ARTIFACT_DIR_NAMES.has(segment));

/**
 * Decides whether a worktree may be reclaimed and lists the gitignored files that must
 * survive it. Nothing is written. A reason is returned for every state in which removal
 * could lose work that only exists in this directory or its submodules' Git data.
 */
export async function inspectDormantWorktree(
  worktreePath: string,
  runGit: ReclaimGitRunner,
  options: { keptBytesLimit?: number } = {}
): Promise<DormantWorktreeInspection> {
  const limit = options.keptBytesLimit ?? RECLAIM_KEPT_BYTES_LIMIT;
  const branchName = await gitSucceeds(
    runGit,
    ['symbolic-ref', '--quiet', '--short', 'HEAD'],
    worktreePath
  );
  if (!branchName) return { eligible: false, reason: 'detached-head' };

  const status = await runGit(
    ['status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=none'],
    worktreePath
  );
  if (status.length > 0) return { eligible: false, reason: 'dirty' };

  const gitDir = await runGit(['rev-parse', '--absolute-git-dir'], worktreePath);
  if (IN_PROGRESS_MARKERS.some((marker) => fs.existsSync(path.join(gitDir, marker)))) {
    return { eligible: false, reason: 'operation-in-progress' };
  }

  // Submodule Git directories live in this worktree's admin directory and are removed
  // with it, including those of deinitialized submodules, so every local commit and
  // stash in each of them must already be on a remote.
  for (const moduleGitDir of await listModuleGitDirs(path.join(gitDir, 'modules'))) {
    const unpublished = await gitSucceeds(
      runGit,
      [
        `--git-dir=${moduleGitDir}`,
        'rev-list',
        '-n',
        '1',
        'HEAD',
        '--branches',
        '--not',
        '--remotes',
      ],
      worktreePath
    );
    const stashes = await gitSucceeds(
      runGit,
      [`--git-dir=${moduleGitDir}`, 'stash', 'list'],
      worktreePath
    );
    if (unpublished !== '' || stashes !== '') {
      return { eligible: false, reason: 'submodule-unpublished' };
    }
  }

  const submodules = splitNul(
    await runGit(
      ['submodule', 'foreach', '--quiet', '--recursive', 'printf "%s\\0" "$displaypath"'],
      worktreePath
    )
  );
  for (const root of ['', ...submodules]) {
    // Skip-worktree and assume-unchanged entries hide local edits from `git status`.
    const tracked = splitNul(
      await runGit(['ls-files', '-z', '-v'], root ? path.join(worktreePath, root) : worktreePath)
    );
    if (tracked.some((entry) => entry[0] === 'S' || /^[a-z]$/.test(entry[0] ?? ''))) {
      return { eligible: false, reason: 'hidden-local-changes' };
    }
  }

  const entries: KeptEntry[] = [];
  let keptBytes = 0;
  for (const root of ['', ...submodules]) {
    const ignored = splitNul(
      await runGit(
        ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
        root ? path.join(worktreePath, root) : worktreePath
      )
    );
    for (const listed of ignored) {
      const relative = path.posix.join(root, listed.replace(/\/$/, ''));
      if (isArtifactPath(relative)) {
        if (await artifactHidesRepository(path.join(worktreePath, relative))) {
          return { eligible: false, reason: 'nested-repository' };
        }
        continue;
      }
      // Files inside a submodule would be restored before the submodule is initialized
      // again and then block its checkout, so such worktrees are kept instead.
      if (root) return { eligible: false, reason: 'submodule-kept-files' };
      const verdict = await collectKept(worktreePath, relative, entries, limit - keptBytes);
      if (verdict === 'nested-repository' || verdict === 'over-limit') {
        return {
          eligible: false,
          reason: verdict === 'nested-repository' ? 'nested-repository' : 'kept-files-over-limit',
        };
      }
      keptBytes += verdict;
    }
  }
  return { eligible: true, branchName, entries, keptBytes };
}

/** Build-artifact directories are discarded, but a repository inside one is not theirs to lose. */
async function artifactHidesRepository(absolute: string): Promise<boolean> {
  const stat = await fs.promises.lstat(absolute);
  if (!stat.isDirectory()) return false;
  return (await containsNestedGitRepo(absolute)).hasGit;
}

/** Every Git directory under `<git-dir>/modules`, nested submodules included. */
async function listModuleGitDirs(modulesDir: string): Promise<string[]> {
  const found: string[] = [];
  const stack = [modulesDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    let children: fs.Dirent[];
    try {
      children = await fs.promises.readdir(current, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (children.some((child) => child.name === 'HEAD' && child.isFile())) {
      found.push(current);
      stack.push(path.join(current, 'modules'));
      continue;
    }
    for (const child of children) {
      if (child.isDirectory()) stack.push(path.join(current, child.name));
    }
  }
  return found;
}

async function collectKept(
  worktreePath: string,
  relative: string,
  entries: KeptEntry[],
  budget: number
): Promise<number | 'nested-repository' | 'over-limit'> {
  const absolute = path.join(worktreePath, relative);
  const stat = await fs.promises.lstat(absolute);
  if (stat.isSymbolicLink()) {
    entries.push({ path: relative, type: 'symlink', target: await fs.promises.readlink(absolute) });
    return 0;
  }
  if (stat.isFile()) {
    if (stat.size > budget) return 'over-limit';
    entries.push({ path: relative, type: 'file', mode: stat.mode & 0o777, size: stat.size });
    return stat.size;
  }
  if (!stat.isDirectory()) return 0;
  const children = await fs.promises.readdir(absolute);
  if (children.includes('.git')) return 'nested-repository';
  let used = 0;
  for (const child of children.sort()) {
    if (DEFAULT_ARTIFACT_DIR_NAMES.has(child)) {
      if (await artifactHidesRepository(path.join(absolute, child))) return 'nested-repository';
      continue;
    }
    const verdict = await collectKept(
      worktreePath,
      path.posix.join(relative, child),
      entries,
      budget - used
    );
    if (typeof verdict !== 'number') return verdict;
    used += verdict;
  }
  return used;
}

/**
 * Copies the inspected files aside and publishes the manifest atomically. Its presence
 * is the record that this worktree was reclaimed.
 */
export async function saveReclaimedFiles(
  worktreePath: string,
  inspection: Extract<DormantWorktreeInspection, { eligible: true }>,
  nowMs: number
): Promise<void> {
  const target = getReclaimedFilesDir(worktreePath);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const staging = await fs.promises.mkdtemp(`${target}.staging-`);
  try {
    for (const entry of inspection.entries) {
      const destination = path.join(staging, FILES_DIR, entry.path);
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      if (entry.type === 'symlink') {
        await fs.promises.symlink(entry.target, destination);
      } else {
        await fs.promises.copyFile(path.join(worktreePath, entry.path), destination);
      }
    }
    const manifest: ReclaimManifest = {
      version: MANIFEST_VERSION,
      branchName: inspection.branchName,
      reclaimedAt: nowMs,
      entries: inspection.entries,
    };
    await fs.promises.writeFile(path.join(staging, MANIFEST_FILE), JSON.stringify(manifest));
    await fs.promises.rename(staging, target);
  } catch (error) {
    await fs.promises.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Removes the saved files, e.g. when the worktree could not be removed after all. */
export async function discardReclaimedFiles(worktreePath: string): Promise<void> {
  await fs.promises.rm(getReclaimedFilesDir(worktreePath), { recursive: true, force: true });
}

const isSafeRelativePath = (relative: string): boolean =>
  relative.length > 0 &&
  !path.posix.isAbsolute(relative) &&
  relative.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');

const isInside = (root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

/** Creates `relative`'s parent inside `worktreeRoot`, refusing any path that leaves it. */
async function ensureParentInside(worktreeRoot: string, relative: string): Promise<boolean> {
  const parent = path.dirname(path.join(worktreeRoot, relative));
  try {
    await fs.promises.mkdir(parent, { recursive: true });
    return isInside(worktreeRoot, await fs.promises.realpath(parent));
  } catch {
    return false;
  }
}

async function sameEntry(source: string, destination: string, entry: KeptEntry): Promise<boolean> {
  const stat = await fs.promises.lstat(destination);
  if (entry.type === 'symlink') {
    return stat.isSymbolicLink() && (await fs.promises.readlink(destination)) === entry.target;
  }
  if (!stat.isFile() || stat.size !== entry.size) return false;
  const [a, b] = await Promise.all([
    fs.promises.readFile(source),
    fs.promises.readFile(destination),
  ]);
  return a.equals(b);
}

export type ReclaimedFilesRestore = { restored: number; conflicts: string[] };

/**
 * Puts saved files back into a recreated worktree. A path the checkout now occupies with
 * different content is left alone and reported; its saved copy is kept beside the
 * worktree data instead of being discarded. Idempotent: an interrupted restore resumes.
 */
export async function restoreReclaimedFiles(
  worktreePath: string,
  nowMs: number
): Promise<ReclaimedFilesRestore | null> {
  const saved = getReclaimedFilesDir(worktreePath);
  let manifest: ReclaimManifest;
  try {
    manifest = JSON.parse(
      await fs.promises.readFile(path.join(saved, MANIFEST_FILE), 'utf8')
    ) as ReclaimManifest;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  if (manifest.version !== MANIFEST_VERSION || !Array.isArray(manifest.entries)) {
    throw new Error(`Unsupported reclaimed worktree manifest in ${saved}`);
  }

  const worktreeRoot = await fs.promises.realpath(worktreePath);
  let restored = 0;
  const conflicts: string[] = [];
  for (const entry of manifest.entries) {
    if (!isSafeRelativePath(entry.path)) {
      conflicts.push(entry.path);
      continue;
    }
    const source = path.join(saved, FILES_DIR, entry.path);
    const destination = path.join(worktreeRoot, entry.path);
    if (!(await ensureParentInside(worktreeRoot, entry.path))) {
      conflicts.push(entry.path);
      continue;
    }
    if (fs.existsSync(destination) || isDanglingSymlink(destination)) {
      if (!(await sameEntry(source, destination, entry))) conflicts.push(entry.path);
      continue;
    }
    if (entry.type === 'symlink') {
      await fs.promises.symlink(entry.target, destination);
    } else {
      await fs.promises.copyFile(source, destination);
      await fs.promises.chmod(destination, entry.mode);
    }
    restored += 1;
  }

  if (conflicts.length === 0) {
    await fs.promises.rm(saved, { recursive: true, force: true });
  } else {
    await fs.promises.rename(saved, `${saved}.conflicts-${nowMs}`);
  }
  return { restored, conflicts };
}

const isDanglingSymlink = (target: string): boolean => {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Session id owning an entry of `<repoDir>/reclaimed`, or null for staging leftovers. */
export function reclaimedEntryOwner(entryName: string): string | null {
  const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:\.conflicts-\d+|\.staging-.+)?$/.exec(
    entryName
  );
  return match?.[1] ?? null;
}
