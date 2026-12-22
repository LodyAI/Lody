import fs from 'fs';
import path from 'path';

import { runCommandTextLegacy } from '@lody/shared/node/process';

import { toShared } from '@/platform/process-options';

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
const LOCAL_FILES_GIT_TIMEOUT_MS = 30_000;

export type ReclaimRetainReason =
  | 'detached-head'
  | 'dirty'
  | 'operation-in-progress'
  | 'locked'
  | 'database-in-use'
  | 'submodule-unpublished'
  | 'submodule-kept-files'
  | 'hidden-local-changes'
  | 'nested-repository'
  | 'kept-files-over-limit'
  | 'kept-files-pending'
  | 'changed-meanwhile';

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
  | {
      eligible: true;
      branchName: string;
      entries: KeptEntry[];
      keptBytes: number;
      /** Build-artifact directories, relative to the worktree, that are not kept. */
      discardedDirs: string[];
    }
  | { eligible: false; reason: ReclaimRetainReason };

/** Runs git in `cwd`; resolves trimmed stdout, rejects on a non-zero exit. */
export type ReclaimGitRunner = (args: string[], cwd: string) => Promise<string>;

/** `<repoDir>/reclaimed/<sessionId>`, beside the `artifact-cleaned` marker. */
export function getReclaimedFilesDir(worktreePath: string): string {
  const resolved = path.resolve(worktreePath);
  return path.join(path.dirname(path.dirname(resolved)), 'reclaimed', path.basename(resolved));
}

/** Local files held while setup runs again (see `runSetupKeepingLocalFiles`). */
const getRestoredFilesDir = (worktreePath: string): string =>
  `${getReclaimedFilesDir(worktreePath)}.restored`;

/** A restore, or the pass that puts restored files back over setup's output, is unfinished. */
export function hasUnfinishedRestore(worktreePath: string): boolean {
  return hasReclaimedFiles(worktreePath) || fs.existsSync(getRestoredFilesDir(worktreePath));
}

/**
 * Where a reclaimed directory is moved while it is checked for late writes. Unlike trash,
 * the sweep leaves this name alone until the owner is archived: it may hold such a write.
 */
export function getReclaimMovedDir(worktreePath: string, nowMs: number): string {
  return `${getReclaimedFilesDir(worktreePath)}.moved-${nowMs}`;
}

/** A checked directory awaiting deletion; the staging name lets the sweep finish it. */
export function getReclaimTrashDir(worktreePath: string, nowMs: number): string {
  return `${getReclaimedFilesDir(worktreePath)}.staging-trash-${nowMs}`;
}

/** The current change time as this filesystem's own clock records it. */
export async function readFilesystemClock(worktreePath: string): Promise<number> {
  const target = getReclaimedFilesDir(worktreePath);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const probe = await fs.promises.mkdtemp(`${target}.staging-clock-`);
  try {
    return (await fs.promises.lstat(probe)).ctimeMs;
  } finally {
    await fs.promises.rm(probe, { recursive: true, force: true });
  }
}

/**
 * Whether anything under `dir` changed at or after `sinceMs`. Change times catch every
 * writer, including editors Lody does not know about. The root itself is not compared,
 * because moving it updates its own change time.
 */
export async function hasChangedSince(
  dir: string,
  sinceMs: number,
  discardedDirs: readonly string[]
): Promise<boolean> {
  const ignored = new Set(discardedDirs.map((relative) => path.join(dir, relative)));
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    for (const child of await fs.promises.readdir(current, { withFileTypes: true })) {
      const absolute = path.join(current, child.name);
      if (ignored.has(absolute)) continue;
      if ((await fs.promises.lstat(absolute)).ctimeMs >= sinceMs) return true;
      if (child.isDirectory()) stack.push(absolute);
    }
  }
  return false;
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

/**
 * SQLite keeps these beside a database while a connection has it open. A service that
 * outlived the conversation would go on writing to the removed file.
 */
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];

const isSqliteSidecar = (file: string): boolean =>
  SQLITE_SIDECAR_SUFFIXES.some((suffix) => file.endsWith(suffix));

const isDatabaseInUse = (file: string): boolean =>
  SQLITE_SIDECAR_SUFFIXES.some((suffix) => fs.existsSync(`${file}${suffix}`));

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
  // `git worktree lock`: Git refuses to unregister it, and someone asked to keep it.
  if (fs.existsSync(path.join(gitDir, 'locked'))) return { eligible: false, reason: 'locked' };

  // Submodule Git directories live in this worktree's admin directory and are removed
  // with it, including those of deinitialized submodules, so everything any local ref
  // (branch, tag, stash) or HEAD reaches there must already be on a remote.
  for (const moduleGitDir of await listModuleGitDirs(path.join(gitDir, 'modules'))) {
    const unpublished = await gitSucceeds(
      runGit,
      [`--git-dir=${moduleGitDir}`, 'rev-list', '-n', '1', 'HEAD', '--all', '--not', '--remotes'],
      worktreePath
    );
    if (unpublished !== '' || !(await isHeadHistoryPublished(moduleGitDir, worktreePath, runGit))) {
      return { eligible: false, reason: 'submodule-unpublished' };
    }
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
      const verdict = await collectKept(
        worktreePath,
        relative,
        entries,
        limit - keptBytes,
        checkedArtifactDirs
      );
      if (typeof verdict !== 'number') {
        return {
          eligible: false,
          reason: verdict === 'over-limit' ? 'kept-files-over-limit' : verdict,
        };
      }
      keptBytes += verdict;
    }
  }
  const discardedDirs = [...checkedArtifactDirs].map((dir) => path.relative(worktreePath, dir));
  return { eligible: true, branchName, entries, keptBytes, discardedDirs };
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

/**
 * Whether every commit HEAD ever pointed to in this submodule is on a remote. A commit
 * made on a detached HEAD and recorded by the parent repository leaves no local ref
 * behind once the parent switches branches; only HEAD's reflog still names it.
 */
async function isHeadHistoryPublished(
  moduleGitDir: string,
  cwd: string,
  runGit: ReclaimGitRunner
): Promise<boolean> {
  const gitDir = `--git-dir=${moduleGitDir}`;
  const history = await gitSucceeds(runGit, [gitDir, 'rev-list', '--walk-reflogs', 'HEAD'], cwd);
  if (history === null) return false;
  const commits = [...new Set(history.split('\n').filter(Boolean))];
  for (let start = 0; start < commits.length; start += 200) {
    const batch = commits.slice(start, start + 200);
    const unpublished = await gitSucceeds(
      runGit,
      [gitDir, 'rev-list', '-n', '1', '--ignore-missing', ...batch, '--not', '--remotes'],
      cwd
    );
    if (unpublished !== '') return false;
  }
  return true;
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
  budget: number,
  artifactDirs: Set<string>
): Promise<number | 'nested-repository' | 'over-limit' | 'database-in-use'> {
  const absolute = path.join(worktreePath, relative);
  const stat = await fs.promises.lstat(absolute);
  if (stat.isSymbolicLink()) {
    entries.push({ path: relative, type: 'symlink', target: await fs.promises.readlink(absolute) });
    return 0;
  }
  if (stat.isFile()) {
    if (isSqliteSidecar(relative)) return 'database-in-use';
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
      artifactDirs.add(path.join(absolute, child.name));
      continue;
    }
    const verdict = await collectKept(
      worktreePath,
      path.posix.join(relative, child.name),
      entries,
      budget - used,
      artifactDirs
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
  await writeBundle(worktreePath, getReclaimedFilesDir(worktreePath), {
    version: MANIFEST_VERSION,
    branchName: inspection.branchName,
    reclaimedAt: nowMs,
    entries: inspection.entries,
  });
}

async function writeBundle(
  worktreePath: string,
  target: string,
  manifest: ReclaimManifest
): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const staging = await fs.promises.mkdtemp(`${getReclaimedFilesDir(worktreePath)}.staging-`);
  try {
    for (const entry of manifest.entries) {
      const destination = path.join(staging, FILES_DIR, entry.path);
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      if (entry.type === 'symlink') {
        await fs.promises.symlink(entry.target, destination);
      } else {
        await fs.promises.copyFile(path.join(worktreePath, entry.path), destination);
      }
    }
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

const gitText: ReclaimGitRunner = async (args, cwd) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
  );
  const output = await runCommandTextLegacy(
    {
      command: 'git',
      args: ['--no-optional-locks', ...args],
      cwd,
      env,
      timeout: LOCAL_FILES_GIT_TIMEOUT_MS,
      check: 'none',
    },
    toShared()
  );
  if (output.code !== 0) {
    throw new Error(`git ${args[0]} failed in ${cwd}: ${output.stderr.trim()}`);
  }
  return output.stdout;
};

/**
 * Runs setup again in a worktree that already went through it, keeping the conversation's
 * own ignored files: setup scripts commonly write local configuration
 * (`cp .env.example .env`) that must not replace them. The copy is durable, so a run cut
 * short by a restart still has the original versions next time. A version found in their
 * place afterwards is set aside, not dropped, because it may be a user's edit made
 * meanwhile. Files beyond the size limit are not covered.
 */
export async function runSetupKeepingLocalFiles(
  worktreePath: string,
  nowMs: number,
  runSetup: () => Promise<void>
): Promise<{ replaced: string[] }> {
  const held = getRestoredFilesDir(worktreePath);
  if (fs.existsSync(held)) {
    // The copy comes from a restore, or from a run that never finished. In the latter case
    // the current files may be the script's or a later edit: set them aside before it runs.
    await reapplyHeldFiles(worktreePath, held, nowMs);
  } else {
    await writeBundle(worktreePath, held, {
      version: MANIFEST_VERSION,
      branchName: '',
      reclaimedAt: nowMs,
      entries: await listLocalFiles(worktreePath),
    });
  }
  let replaced: string[] = [];
  try {
    await runSetup();
  } finally {
    replaced = await reapplyHeldFiles(worktreePath, held, nowMs);
    await fs.promises.rm(held, { recursive: true, force: true });
  }
  return { replaced };
}

async function listLocalFiles(worktreePath: string): Promise<KeptEntry[]> {
  const entries: KeptEntry[] = [];
  const verdicts = new Map<string, boolean>();
  let budget = RECLAIM_KEPT_BYTES_LIMIT;
  const repoRoots = [worktreePath];
  for (const repoRoot of repoRoots) {
    for (const line of splitNul(await gitText(['ls-files', '-z', '--stage'], repoRoot))) {
      if (!line.startsWith('160000 ')) continue;
      const submodule = path.join(repoRoot, line.slice(line.indexOf('\t') + 1));
      if (fs.existsSync(path.join(submodule, '.git'))) repoRoots.push(submodule);
    }
    const ignored = splitNul(
      await gitText(
        ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
        repoRoot
      )
    );
    const prefix = path.relative(worktreePath, repoRoot).split(path.sep).join('/');
    for (const listed of ignored) {
      const relative = listed.replace(/\/$/, '');
      if ((await findArtifactDir(repoRoot, relative, verdicts)) !== null) continue;
      const found = path.posix.join(prefix, relative);
      budget -= await collectCopyable(worktreePath, found, entries, budget);
    }
  }
  return entries;
}

/** Like `collectKept`, but leaves out what does not fit instead of refusing. */
async function collectCopyable(
  worktreePath: string,
  relative: string,
  entries: KeptEntry[],
  budget: number
): Promise<number> {
  const absolute = path.join(worktreePath, relative);
  const stat = await fs.promises.lstat(absolute);
  if (!stat.isDirectory()) {
    const used = await collectKept(worktreePath, relative, entries, budget, new Set());
    return typeof used === 'number' ? used : 0;
  }
  const children = await fs.promises.readdir(absolute, { withFileTypes: true });
  if (children.some((child) => child.name === '.git')) return 0;
  let used = 0;
  for (const child of children) {
    if (child.isDirectory() && DEFAULT_ARTIFACT_DIR_NAMES.has(child.name)) continue;
    const childPath = path.posix.join(relative, child.name);
    used += await collectCopyable(worktreePath, childPath, entries, budget - used);
  }
  return used;
}

/**
 * Puts held files in place; differing versions move to a new `.conflicts-*` directory. A
 * database in use, for example by a service setup started, stays, and the held copy moves
 * there instead.
 */
async function reapplyHeldFiles(
  worktreePath: string,
  held: string,
  nowMs: number
): Promise<string[]> {
  const manifest = await readManifest(held);
  if (!manifest) return [];
  const conflicts = `${getReclaimedFilesDir(worktreePath)}.conflicts-`;
  let stamp = nowMs;
  while (fs.existsSync(`${conflicts}${stamp}`)) stamp += 1;
  const setAsideDir = `${conflicts}${stamp}`;
  const worktreeRoot = await fs.promises.realpath(worktreePath);
  const replaced: string[] = [];
  for (const entry of manifest.entries) {
    if (!isSafeRelativePath(entry.path)) continue;
    const source = path.join(held, FILES_DIR, entry.path);
    const destination = path.join(worktreeRoot, entry.path);
    if (!(await ensureParentInside(worktreeRoot, entry.path))) continue;
    if (fs.existsSync(destination) || isDanglingSymlink(destination)) {
      if (await sameEntry(source, destination, entry)) continue;
      const setAside = path.join(setAsideDir, FILES_DIR, entry.path);
      await fs.promises.mkdir(path.dirname(setAside), { recursive: true });
      if (isDatabaseInUse(destination)) {
        await writeEntry(source, setAside, entry);
        continue;
      }
      await fs.promises.rename(destination, setAside);
      replaced.push(entry.path);
    }
    await writeEntry(source, destination, entry);
  }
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
    /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:\.conflicts-\d+|\.moved-\d+|\.restored|\.staging-.+)?$/.exec(
      entryName
    );
  return match?.[1] ?? null;
}
