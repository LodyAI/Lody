import fs from 'fs';
import path from 'path';

import {
  clearWorktreeArtifactsCleaned,
  DEFAULT_ARTIFACT_DIR_NAMES,
  hasWorktreeArtifactsCleaned,
  readGit,
} from './worktree-artifact-cleaner';

/**
 * A conversation's own gitignored files (`.env`, design artifacts, attachments) while the
 * worktree around them is rebuilt: by setup running again, or by a reclaim that removed it.
 *
 * INVARIANTS (specs/session-worktree-lifecycle.md)
 * - The held copy `<repoDir>/reclaimed/<sessionId>` mirrors files owed to the worktree. It
 *   appears by one rename, so it is complete or absent, and never replaces an earlier one.
 * - Only `rerunWorktreeSetup` pays it back, and removes it once every file is in place.
 * - Putting files back drops nothing: whichever version loses goes to `.replaced-<ms>`.
 */

/** Local files held for one worktree may total at most this. */
export const LOCAL_FILES_BYTES_LIMIT = 20 * 1024 * 1024;

export type LeftOutReason = 'nested-repository' | 'database-in-use' | 'over-limit';

export type LocalFiles = {
  /** Files and symlinks, relative to the worktree and `/`-separated. */
  paths: string[];
  /** Why other local content is not in `paths`; empty when `paths` is everything. */
  leftOut: ReadonlySet<LeftOutReason>;
};

export function heldFilesDir(worktreePath: string): string {
  const resolved = path.resolve(worktreePath);
  return path.join(path.dirname(path.dirname(resolved)), 'reclaimed', path.basename(resolved));
}

export function hasHeldFiles(worktreePath: string): boolean {
  return fs.existsSync(heldFilesDir(worktreePath));
}

export const splitNul = (output: string): string[] => output.split('\0').filter(Boolean);

/**
 * SQLite keeps these beside a database while a connection has it open. Copying or replacing
 * the file under a running service would lose that service's writes.
 */
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];
const isDatabaseInUse = (file: string): boolean =>
  SQLITE_SIDECAR_SUFFIXES.some(
    (suffix) => file.endsWith(suffix) || fs.existsSync(`${file}${suffix}`)
  );

/**
 * The worktree itself (`''`) and its initialized submodules, nested ones included. `strays`
 * are submodule paths holding files Git reports nothing about: uninitialized, or a clone
 * made in place.
 */
export async function listCheckouts(
  worktreePath: string
): Promise<{ checkouts: string[]; strays: string[] }> {
  const checkouts = [''];
  const strays: string[] = [];
  for (const checkout of checkouts) {
    const staged = await readGit(path.join(worktreePath, checkout), ['ls-files', '-z', '--stage']);
    for (const line of splitNul(staged)) {
      if (!line.startsWith('160000 ')) continue;
      const submodule = path.posix.join(checkout, line.slice(line.indexOf('\t') + 1));
      const absolute = path.join(worktreePath, submodule);
      const dotGit = await lstatIfPresent(path.join(absolute, '.git'));
      if (dotGit?.isFile()) checkouts.push(submodule);
      else if (fs.existsSync(absolute) && fs.readdirSync(absolute).length > 0) {
        strays.push(submodule);
      }
    }
  }
  return { checkouts, strays };
}

/** Lists the gitignored files of a worktree and its submodules. Nothing is written. */
export async function listLocalFiles(
  worktreePath: string,
  checkouts: readonly string[],
  /** Directory names not descended into. */
  skipDirNames: ReadonlySet<string> = new Set()
): Promise<LocalFiles> {
  const paths: string[] = [];
  const leftOut = new Set<LeftOutReason>();
  let bytes = 0;
  const visit = async (relative: string): Promise<void> => {
    const absolute = path.join(worktreePath, relative);
    const stat = await fs.promises.lstat(absolute);
    if (stat.isDirectory()) {
      if (skipDirNames.has(path.posix.basename(relative))) return;
      const names = await fs.promises.readdir(absolute);
      if (names.includes('.git')) {
        leftOut.add('nested-repository');
        return;
      }
      for (const name of names) await visit(path.posix.join(relative, name));
      return;
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) return;
    if (isDatabaseInUse(absolute)) leftOut.add('database-in-use');
    else if (bytes + stat.size > LOCAL_FILES_BYTES_LIMIT) leftOut.add('over-limit');
    else {
      bytes += stat.size;
      paths.push(relative);
    }
  };
  for (const checkout of checkouts) {
    const ignored = await readGit(path.join(worktreePath, checkout), [
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
    ]);
    for (const listed of splitNul(ignored)) {
      await visit(path.posix.join(checkout, listed.replace(/\/$/, '')));
    }
  }
  return { paths, leftOut };
}

/** Copies `paths` from `source` aside; from then on they are owed to the worktree. */
export async function holdLocalFiles(
  worktreePath: string,
  paths: readonly string[],
  source: string = worktreePath
): Promise<void> {
  const held = heldFilesDir(worktreePath);
  const staging = `${held}.staging`;
  await fs.promises.rm(staging, { recursive: true, force: true });
  await fs.promises.mkdir(staging, { recursive: true });
  try {
    for (const relative of paths) {
      await copyTree(path.join(source, relative), path.join(staging, relative));
    }
    await fs.promises.rename(staging, held);
  } catch (error) {
    await fs.promises.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Setup must run before the next turn: artifacts were removed, or files are owed. */
export function needsSetupRerun(worktreePath: string): boolean {
  return hasWorktreeArtifactsCleaned(worktreePath) || hasHeldFiles(worktreePath);
}

const setupReruns = new Map<string, Promise<string[]>>();

/**
 * Runs setup again if the worktree needs it, with the conversation's local files winning over
 * whatever the script writes (`cp .env.example .env`). A root and its child Tabs share the
 * directory, so calls queue and a call that finds nothing left to do returns. After a failure
 * or a restart the next call resumes. Resolves the paths whose other version was set aside.
 */
export async function rerunWorktreeSetup(
  worktreePath: string,
  runSetup: () => Promise<void>,
  signal?: AbortSignal
): Promise<string[]> {
  const previous = setupReruns.get(worktreePath);
  const run = (async () => {
    await previous?.catch(() => undefined);
    signal?.throwIfAborted();
    if (!needsSetupRerun(worktreePath)) return [];
    const held = heldFilesDir(worktreePath);
    // Owed by a reclaim or an interrupted run; an edit made since then is set aside.
    const resumed = hasHeldFiles(worktreePath);
    const replaced = resumed ? await putBackHeldFiles(worktreePath) : [];
    const { checkouts } = await listCheckouts(worktreePath);
    const { paths } = await listLocalFiles(worktreePath, checkouts, DEFAULT_ARTIFACT_DIR_NAMES);
    if (resumed) {
      // Files created since that run count too, such as a `.env` the user filled in.
      for (const file of paths) {
        const copy = path.join(held, file);
        if (!(await lstatIfPresent(copy))) {
          await place(path.join(worktreePath, file), copy, `${held}.incoming`);
        }
      }
    } else {
      await holdLocalFiles(worktreePath, paths);
    }
    // Setup would write through a link into a file outside the worktree. As on its first run,
    // it does not see these; they come back afterwards.
    for (const file of paths) {
      const absolute = path.join(worktreePath, file);
      if ((await lstatIfPresent(absolute))?.isSymbolicLink()) await fs.promises.rm(absolute);
    }
    try {
      await runSetup();
    } finally {
      replaced.push(...(await putBackHeldFiles(worktreePath)));
      await fs.promises.rm(held, { recursive: true, force: true });
    }
    await clearWorktreeArtifactsCleaned(worktreePath);
    return replaced;
  })();
  setupReruns.set(worktreePath, run);
  try {
    return await run;
  } finally {
    if (setupReruns.get(worktreePath) === run) setupReruns.delete(worktreePath);
  }
}

/**
 * Merges the held copy into the worktree. The held version wins, except over a path the
 * checkout itself now occupies or a database in use.
 */
async function putBackHeldFiles(worktreePath: string): Promise<string[]> {
  const held = heldFilesDir(worktreePath);
  const tracked = new Set(splitNul(await readGit(worktreePath, ['ls-files', '-z'])));
  let stamp = Date.now();
  while (fs.existsSync(`${held}.replaced-${stamp}`)) stamp += 1;
  const replacedDir = `${held}.replaced-${stamp}`;
  const replaced: string[] = [];
  const incoming = `${held}.incoming`;
  const visit = async (relative: string): Promise<void> => {
    const source = path.join(held, relative);
    const target = path.join(worktreePath, relative);
    const current = await lstatIfPresent(target);
    if (current === null) return await place(source, target, incoming);
    if ((await fs.promises.lstat(source)).isDirectory() && current.isDirectory()) {
      for (const name of await fs.promises.readdir(source)) {
        await visit(path.posix.join(relative, name));
      }
      return;
    }
    if (await isSameFile(source, target)) return;
    const setAside = path.join(replacedDir, relative);
    if (current.isDirectory() || tracked.has(relative) || isDatabaseInUse(target)) {
      await copyTree(source, setAside);
    } else {
      await fs.promises.mkdir(path.dirname(setAside), { recursive: true });
      await fs.promises.rename(target, setAside);
      await place(source, target, incoming);
    }
    replaced.push(relative);
  };
  for (const name of await fs.promises.readdir(held)) await visit(name);
  return replaced;
}

/** Copies by way of `incoming` and a rename, so a failure never leaves a partial target. */
async function place(source: string, target: string, incoming: string): Promise<void> {
  await fs.promises.rm(incoming, { recursive: true, force: true });
  await copyTree(source, incoming);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.rename(incoming, target);
}

/** Copies a file, symlink or directory, creating the destination's parents. */
const copyTree = (source: string, destination: string): Promise<void> =>
  fs.promises.cp(source, destination, { recursive: true, verbatimSymlinks: true });

async function lstatIfPresent(target: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(target);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function isSameFile(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([fs.promises.lstat(a), fs.promises.lstat(b)]);
  if (first.isSymbolicLink() && second.isSymbolicLink()) {
    return (await fs.promises.readlink(a)) === (await fs.promises.readlink(b));
  }
  if (!first.isFile() || !second.isFile() || first.size !== second.size) return false;
  const [left, right] = await Promise.all([fs.promises.readFile(a), fs.promises.readFile(b)]);
  return left.equals(right);
}
