import fs from 'fs';
import path from 'path';

import { rethrowWorktreeGitInfrastructureFailure } from './git-execution-legacy';
import {
  containsNestedGitRepo,
  DEFAULT_ARTIFACT_DIR_NAMES,
  isGitIgnored,
} from './worktree-artifact-cleaner';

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

/** Files already put back, held until setup has run (see `reapplyRestoredFiles`). */
const getRestoredFilesDir = (worktreePath: string): string =>
  `${getReclaimedFilesDir(worktreePath)}.restored`;

/** A restore, or the pass that puts restored files back over setup's output, is unfinished. */
export function hasUnfinishedRestore(worktreePath: string): boolean {
  return hasReclaimedFiles(worktreePath) || fs.existsSync(getRestoredFilesDir(worktreePath));
}

/**
 * Where a reclaimed directory is moved before deletion. The staging name lets the sweep
 * finish a deletion that failed or was interrupted.
 */
export function getReclaimTrashDir(worktreePath: string, nowMs: number): string {
  return `${getReclaimedFilesDir(worktreePath)}.staging-trash-${nowMs}`;
}

/** The worktree was reclaimed and its kept files have not all been put back yet. */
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

const hasErrorCode = (error: unknown, ...codes: string[]): boolean =>
  error instanceof Error && 'code' in error && codes.includes(String(error.code));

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

/**
 * The build-artifact directory holding `relative`, or null. As in artifact cleanup the
 * directory itself must be ignored: a tracked `src/build/` is source, so an ignored
 * `src/build/.env` is not an artifact.
 */
async function findArtifactDir(
  repoRoot: string,
  relative: string,
  verdicts: Map<string, boolean>
): Promise<string | null> {
  const segments = relative.split('/');
  for (const [index, segment] of segments.entries()) {
    if (!DEFAULT_ARTIFACT_DIR_NAMES.has(segment)) continue;
    const candidate = segments.slice(0, index + 1).join('/');
    const absolute = path.join(repoRoot, candidate);
    let isArtifact = verdicts.get(absolute);
    if (isArtifact === undefined) {
      isArtifact =
        (await fs.promises.lstat(absolute)).isDirectory() &&
        (await isGitIgnored(repoRoot, absolute));
      verdicts.set(absolute, isArtifact);
    }
    if (isArtifact) return absolute;
  }
  return null;
}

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
  // with it, including those of deinitialized submodules, so everything any local ref
  // (branch, tag, stash) or HEAD reaches there must already be on a remote.
  for (const moduleGitDir of await listModuleGitDirs(path.join(gitDir, 'modules'))) {
    const unpublished = await gitSucceeds(
      runGit,
      [`--git-dir=${moduleGitDir}`, 'rev-list', '-n', '1', 'HEAD', '--all', '--not', '--remotes'],
      worktreePath
    );
    if (unpublished !== '') return { eligible: false, reason: 'submodule-unpublished' };
  }

  const entries: KeptEntry[] = [];
  let keptBytes = 0;
  const artifactVerdicts = new Map<string, boolean>();
  const checkedArtifactDirs = new Set<string>();
  const repoRoots = [worktreePath];
  for (const repoRoot of repoRoots) {
    const tracked = splitNul(await runGit(['ls-files', '-z', '-v', '--stage'], repoRoot));
    for (const line of tracked) {
      // `<tag> <mode> <object> <stage>\t<path>`. Skip-worktree (`S`) and assume-unchanged
      // (lowercase) entries hide local edits from `git status`.
      if (/^[Sa-z]/.test(line)) return { eligible: false, reason: 'hidden-local-changes' };
      if (line.slice(2, 8) !== '160000') continue;
      const submodule = path.join(repoRoot, line.slice(line.indexOf('\t') + 1));
      const state = await inspectSubmoduleDir(submodule);
      if (state === 'populated') repoRoots.push(submodule);
      else if (state !== 'empty') return { eligible: false, reason: state };
    }

    const ignored = splitNul(
      await runGit(
        ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
        repoRoot
      )
    );
    for (const listed of ignored) {
      const relative = listed.replace(/\/$/, '');
      const artifactDir = await findArtifactDir(repoRoot, relative, artifactVerdicts);
      if (artifactDir !== null) {
        if (checkedArtifactDirs.has(artifactDir)) continue;
        checkedArtifactDirs.add(artifactDir);
        // A repository inside a discarded artifact directory is not an artifact.
        if ((await containsNestedGitRepo(artifactDir)).hasGit) {
          return { eligible: false, reason: 'nested-repository' };
        }
        continue;
      }
      // Files inside a submodule would be restored before the submodule is initialized
      // again and then block its checkout, so such worktrees are kept instead.
      if (repoRoot !== worktreePath) return { eligible: false, reason: 'submodule-kept-files' };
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

/**
 * What a submodule path holds. Git reports nothing about files in an uninitialized
 * submodule, and an in-place `.git` directory is a clone removed with the worktree.
 */
async function inspectSubmoduleDir(
  submodule: string
): Promise<'empty' | 'populated' | 'nested-repository' | 'submodule-kept-files'> {
  let children: fs.Dirent[];
  try {
    children = await fs.promises.readdir(submodule, { withFileTypes: true });
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return 'empty';
    throw error;
  }
  const dotGit = children.find((child) => child.name === '.git');
  if (dotGit) return dotGit.isFile() ? 'populated' : 'nested-repository';
  return children.length === 0 ? 'empty' : 'submodule-kept-files';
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
      if (hasErrorCode(error, 'ENOENT')) continue;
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
  const children = await fs.promises.readdir(absolute, { withFileTypes: true });
  if (children.some((child) => child.name === '.git')) return 'nested-repository';
  let used = 0;
  for (const child of children) {
    // Everything below an ignored directory is ignored, so the name decides here.
    if (child.isDirectory() && DEFAULT_ARTIFACT_DIR_NAMES.has(child.name)) {
      if ((await containsNestedGitRepo(path.join(absolute, child.name))).hasGit) {
        return 'nested-repository';
      }
      continue;
    }
    const verdict = await collectKept(
      worktreePath,
      path.posix.join(relative, child.name),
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
  await fs.promises.rm(getRestoredFilesDir(worktreePath), { recursive: true, force: true });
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

/**
 * Creates `relative`'s parent inside `worktreeRoot`. False when the checkout occupies the
 * path or it leads elsewhere; other I/O errors propagate so the restore is retried.
 */
async function ensureParentInside(worktreeRoot: string, relative: string): Promise<boolean> {
  const parent = path.dirname(path.join(worktreeRoot, relative));
  try {
    await fs.promises.mkdir(parent, { recursive: true });
  } catch (error) {
    if (hasErrorCode(error, 'EEXIST', 'ENOTDIR')) return false;
    throw error;
  }
  return isInside(worktreeRoot, await fs.promises.realpath(parent));
}

/** Writes one saved entry through a temporary name, so a failed copy never looks restored. */
async function writeEntry(source: string, destination: string, entry: KeptEntry): Promise<void> {
  const temporary = `${destination}.lody-restore`;
  await fs.promises.rm(temporary, { force: true });
  try {
    if (entry.type === 'symlink') {
      await fs.promises.symlink(entry.target, temporary);
    } else {
      await fs.promises.copyFile(source, temporary);
      await fs.promises.chmod(temporary, entry.mode);
    }
    await fs.promises.rename(temporary, destination);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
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
  const manifest = await readManifest(saved);
  if (!manifest) return null;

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
    await writeEntry(source, destination, entry);
    restored += 1;
  }

  if (conflicts.length === 0) {
    const held = getRestoredFilesDir(worktreePath);
    await fs.promises.rm(held, { recursive: true, force: true });
    await fs.promises.rename(saved, held);
  } else {
    await fs.promises.rename(saved, `${saved}.conflicts-${nowMs}`);
  }
  return { restored, conflicts };
}

/**
 * Puts restored files back over whatever setup wrote, then drops the held copy. Setup
 * scripts commonly create local configuration (`cp .env.example .env`), which must not
 * replace the conversation's own version. Returns the replaced paths.
 */
export async function reapplyRestoredFiles(worktreePath: string): Promise<string[]> {
  const held = getRestoredFilesDir(worktreePath);
  const manifest = await readManifest(held);
  if (!manifest) return [];
  const worktreeRoot = await fs.promises.realpath(worktreePath);
  const replaced: string[] = [];
  for (const entry of manifest.entries) {
    if (!isSafeRelativePath(entry.path)) continue;
    const source = path.join(held, FILES_DIR, entry.path);
    const destination = path.join(worktreeRoot, entry.path);
    if (!(await ensureParentInside(worktreeRoot, entry.path))) continue;
    if (fs.existsSync(destination) || isDanglingSymlink(destination)) {
      if (!fs.existsSync(held)) break;
      if (await sameEntry(source, destination, entry)) continue;
      if ((await fs.promises.lstat(destination)).isDirectory()) continue;
    }
    try {
      await writeEntry(source, destination, entry);
    } catch (error) {
      // The root's and a child Tab's setup can finish together; the other pass is done.
      if (hasErrorCode(error, 'ENOENT') && !fs.existsSync(held)) break;
      throw error;
    }
    replaced.push(entry.path);
  }
  await fs.promises.rm(held, { recursive: true, force: true });
  return replaced;
}

async function readManifest(dir: string): Promise<ReclaimManifest | null> {
  let manifest: ReclaimManifest;
  try {
    manifest = JSON.parse(
      await fs.promises.readFile(path.join(dir, MANIFEST_FILE), 'utf8')
    ) as ReclaimManifest;
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return null;
    throw error;
  }
  if (manifest.version !== MANIFEST_VERSION || !Array.isArray(manifest.entries)) {
    throw new Error(`Unsupported reclaimed worktree manifest in ${dir}`);
  }
  return manifest;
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
  const match =
    /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:\.conflicts-\d+|\.restored|\.staging-.+)?$/.exec(
      entryName
    );
  return match?.[1] ?? null;
}
