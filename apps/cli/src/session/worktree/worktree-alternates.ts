import crypto from 'node:crypto';
import path from 'node:path';
import { Cause, Effect, FileSystem, Option, type PlatformError } from 'effect';
import { isSafeProjectPath, type SessionId } from '@lody/shared';
import { errnoCode } from '@lody/shared/node/process';
import { WorktreeGit, WorktreeGitCommandFailed, WorktreeGitExecutionFailed } from './git-execution';

const MAX_MODULES_SCAN_DEPTH = 16;
const MAX_SUBMODULE_SCAN_DEPTH = 6;
const MAX_GITMODULES_BYTES = 1024 * 1024;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

interface AlternateCandidate {
  readonly gitDir: string;
  readonly alternatesPath: string;
}

const filesystemFailure = (error: PlatformError.PlatformError) =>
  new WorktreeGitExecutionFailed({ message: error.message, cause: error });

const optionalFile = <A, B>(program: Effect.Effect<A, PlatformError.PlatformError>, absent: B) =>
  program.pipe(
    Effect.catchCause((cause) => {
      const error = Cause.findErrorOption(cause);
      if (cause.reasons.length === 1 && Option.isSome(error)) {
        const tag = error.value.reason._tag;
        if (tag === 'NotFound' || errnoCode(error.value.reason.cause) === 'ENOTDIR') {
          return Effect.succeed(absent);
        }
      }
      return Effect.failCause(Cause.map(cause, filesystemFailure));
    })
  );

const isSymlink = (filesystem: FileSystem.FileSystem, targetPath: string) =>
  filesystem.readLink(targetPath).pipe(
    Effect.as(true),
    Effect.catchCause((cause) => {
      const error = Cause.findErrorOption(cause);
      if (cause.reasons.length === 1 && Option.isSome(error)) {
        if (error.value.reason._tag === 'NotFound') return Effect.succeed(false);
        const code = errnoCode(error.value.reason.cause);
        if (code === 'EINVAL' || code === 'ENOTDIR') return Effect.succeed(false);
      }
      return Effect.failCause(Cause.map(cause, filesystemFailure));
    })
  );

const realPathOrResolved = (filesystem: FileSystem.FileSystem, targetPath: string) =>
  optionalFile(filesystem.realPath(targetPath), path.resolve(targetPath));

const isPathInside = (candidate: string, root: string): boolean => {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

const parseGitdirFile = (content: string, parentDir: string): string | null => {
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
  if (!match?.[1]) return null;
  return path.resolve(parentDir, match[1]);
};

const parseAlternateLine = (rawLine: string): string | null => {
  const trimmed = rawLine.replace(/\r$/, '');
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return trimmed;
};

const isolateSiblingFailure = <A>(
  program: Effect.Effect<A, WorktreeGitExecutionFailed | WorktreeGitCommandFailed>,
  fallback: A,
  context: string
) =>
  program.pipe(
    Effect.catchCause((cause) => {
      const error = Cause.findErrorOption(cause);
      if (
        cause.reasons.length === 1 &&
        Option.isSome(error) &&
        (error.value instanceof WorktreeGitExecutionFailed ||
          error.value instanceof WorktreeGitCommandFailed)
      ) {
        return Effect.as(Effect.logWarning(`${context}: ${error.value.message}`), fallback);
      }
      return Effect.failCause(cause);
    })
  );

const parseGitmodulesPaths = (content: string): string[] => {
  const paths: string[] = [];
  let inSubmoduleSection = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      inSubmoduleSection = /^\[\s*submodule\b/i.test(line);
      continue;
    }
    if (!inSubmoduleSection) continue;
    const match = /^path\s*=\s*(.+)$/i.exec(line);
    if (!match?.[1]) continue;
    let value = match[1].trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
    } else {
      value = value.replace(/\s+[#;].*$/, '').trim();
    }
    if (value) paths.push(value);
  }
  return paths;
};

const isRelativePathWithoutSymlinks = Effect.fnUntraced(function* (
  filesystem: FileSystem.FileSystem,
  baseDir: string,
  relativePath: string
) {
  let current = baseDir;
  for (const segment of relativePath.split('/')) {
    if (!segment || segment === '.' || segment === '..') return false;
    current = path.join(current, segment);
    if (yield* isSymlink(filesystem, current)) return false;
  }
  return true;
});

const resolveWorktreeGitDir = Effect.fnUntraced(function* (
  filesystem: FileSystem.FileSystem,
  worktreePath: string
) {
  const dotGitPath = path.join(worktreePath, '.git');
  if (yield* isSymlink(filesystem, dotGitPath)) return null;
  const stat = yield* optionalFile(filesystem.stat(dotGitPath), undefined);
  if (!stat) return null;
  if (stat.type === 'Directory') return yield* realPathOrResolved(filesystem, dotGitPath);
  if (stat.type !== 'File') return null;
  const content = yield* optionalFile(filesystem.readFileString(dotGitPath), null);
  if (!content) return null;
  const resolved = parseGitdirFile(content, worktreePath);
  if (!resolved) return null;
  return yield* realPathOrResolved(filesystem, resolved);
});

const resolveCommonGitDir = Effect.fnUntraced(function* (
  filesystem: FileSystem.FileSystem,
  repoOrGitDir: string
) {
  const embedded = yield* resolveWorktreeGitDir(filesystem, repoOrGitDir);
  const gitDir = embedded ?? (yield* realPathOrResolved(filesystem, repoOrGitDir));
  const commonDirPath = path.join(gitDir, 'commondir');
  if (yield* isSymlink(filesystem, commonDirPath)) return gitDir;
  const commonDirContent = yield* optionalFile(filesystem.readFileString(commonDirPath), null);
  if (!commonDirContent) return gitDir;
  const trimmed = commonDirContent.trim();
  if (!trimmed) return gitDir;
  return yield* realPathOrResolved(filesystem, path.resolve(gitDir, trimmed));
});

const recordAlternatesForGitDir = Effect.fnUntraced(function* (
  filesystem: FileSystem.FileSystem,
  gitDir: string,
  allowedRoots: readonly string[],
  seen: Set<string>,
  candidates: AlternateCandidate[]
) {
  if (!allowedRoots.some((root) => isPathInside(gitDir, root))) return;
  if (!(yield* isRelativePathWithoutSymlinks(filesystem, gitDir, 'objects/info/alternates')))
    return;
  const alternatesPath = path.join(gitDir, 'objects', 'info', 'alternates');
  const stat = yield* optionalFile(filesystem.stat(alternatesPath), undefined);
  if (stat?.type !== 'File') return;
  const realAlternates = yield* realPathOrResolved(filesystem, alternatesPath);
  if (!isPathInside(realAlternates, gitDir)) return;
  if (seen.has(realAlternates)) return;
  seen.add(realAlternates);
  candidates.push({ gitDir, alternatesPath: realAlternates });
});

const collectModuleDirAlternates = (
  filesystem: FileSystem.FileSystem,
  dir: string,
  allowedRoots: readonly string[],
  depth: number,
  seen: Set<string>,
  candidates: AlternateCandidate[]
): Effect.Effect<void, WorktreeGitExecutionFailed> =>
  Effect.gen(function* () {
    if (depth > MAX_MODULES_SCAN_DEPTH) return;
    if (yield* isSymlink(filesystem, dir)) return;
    yield* recordAlternatesForGitDir(filesystem, dir, allowedRoots, seen, candidates);
    const entries = yield* optionalFile(filesystem.readDirectory(dir), [] as string[]);
    for (const entry of entries) {
      if (
        entry === 'objects' ||
        entry === 'refs' ||
        entry === 'logs' ||
        entry === 'hooks' ||
        entry === 'info' ||
        entry === 'branches'
      ) {
        continue;
      }
      const child = path.join(dir, entry);
      if (yield* isSymlink(filesystem, child)) continue;
      const stat = yield* optionalFile(filesystem.stat(child), undefined);
      if (stat?.type !== 'Directory') continue;
      yield* collectModuleDirAlternates(
        filesystem,
        child,
        allowedRoots,
        depth + 1,
        seen,
        candidates
      );
    }
  });

const collectSubmoduleWorktreeAlternates = (
  filesystem: FileSystem.FileSystem,
  repoRoot: string,
  allowedRoots: readonly string[],
  depth: number,
  seen: Set<string>,
  candidates: AlternateCandidate[]
): Effect.Effect<void, WorktreeGitExecutionFailed> =>
  Effect.gen(function* () {
    if (depth > MAX_SUBMODULE_SCAN_DEPTH) return;
    const gitmodulesPath = path.join(repoRoot, '.gitmodules');
    if (yield* isSymlink(filesystem, gitmodulesPath)) return;
    const stat = yield* optionalFile(filesystem.stat(gitmodulesPath), undefined);
    if (stat?.type !== 'File' || Number(stat.size) > MAX_GITMODULES_BYTES) return;
    const content = yield* optionalFile(filesystem.readFileString(gitmodulesPath), null);
    if (!content) return;
    for (const rawSubPath of parseGitmodulesPaths(content)) {
      const normalized = rawSubPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!isSafeProjectPath(normalized)) continue;
      if (!(yield* isRelativePathWithoutSymlinks(filesystem, repoRoot, normalized))) continue;
      const subDir = path.join(repoRoot, normalized);
      const subStat = yield* optionalFile(filesystem.stat(subDir), undefined);
      if (subStat?.type !== 'Directory') continue;
      const subGitDir = yield* resolveWorktreeGitDir(filesystem, subDir);
      if (subGitDir) {
        yield* recordAlternatesForGitDir(filesystem, subGitDir, allowedRoots, seen, candidates);
      }
      yield* collectSubmoduleWorktreeAlternates(
        filesystem,
        subDir,
        allowedRoots,
        depth + 1,
        seen,
        candidates
      );
    }
  });

export interface DissociateSiblingAlternatesOptions {
  readonly worktreePath: string;
  readonly worktreesDir: string;
  readonly worktreeSubdirectory?: string;
  readonly gitAdminCwd: string;
  readonly sessionId: SessionId;
}

export const dissociateSiblingWorktreeAlternates = Effect.fn('dissociateSiblingWorktreeAlternates')(
  function* (options: DissociateSiblingAlternatesOptions) {
    const filesystem = yield* FileSystem.FileSystem;
    const git = yield* WorktreeGit;

    const vanishingRoots: string[] = [];
    const worktreeReal = yield* realPathOrResolved(filesystem, options.worktreePath);
    vanishingRoots.push(worktreeReal);

    const adminReal = yield* resolveCommonGitDir(filesystem, options.gitAdminCwd);
    const adminWorktreesDir = path.join(adminReal, 'worktrees');
    const worktreeGitDir = yield* resolveWorktreeGitDir(filesystem, options.worktreePath);
    if (
      worktreeGitDir &&
      worktreeGitDir !== adminReal &&
      isPathInside(worktreeGitDir, adminWorktreesDir)
    ) {
      vanishingRoots.push(worktreeGitDir);
    }

    const matchesVanishingRoot = (resolvedAltPath: string): boolean =>
      vanishingRoots.some((root) => isPathInside(resolvedAltPath, root));

    const seen = new Set<string>();
    const candidates: AlternateCandidate[] = [];

    const adminEntries = yield* isolateSiblingFailure(
      optionalFile(filesystem.readDirectory(adminWorktreesDir), [] as string[]),
      [] as string[],
      `Failed to scan worktree admin directory ${adminWorktreesDir} before removing worktree ${options.sessionId}`
    );
    for (const entry of adminEntries) {
      yield* isolateSiblingFailure(
        Effect.gen(function* () {
          const entryDir = path.join(adminWorktreesDir, entry);
          if (yield* isSymlink(filesystem, entryDir)) return;
          const entryReal = yield* realPathOrResolved(filesystem, entryDir);
          if (matchesVanishingRoot(entryReal)) return;
          const modulesDir = path.join(entryReal, 'modules');
          const modulesStat = yield* optionalFile(filesystem.stat(modulesDir), undefined);
          if (modulesStat?.type === 'Directory') {
            yield* collectModuleDirAlternates(
              filesystem,
              modulesDir,
              [adminWorktreesDir],
              0,
              seen,
              candidates
            );
          }
        }),
        undefined,
        `Failed to inspect sibling admin worktree ${entry} before removing worktree ${options.sessionId}`
      );
    }

    const worktreesDirReal = yield* realPathOrResolved(filesystem, options.worktreesDir);
    const siblingEntries = yield* isolateSiblingFailure(
      optionalFile(filesystem.readDirectory(worktreesDirReal), [] as string[]),
      [] as string[],
      `Failed to scan sibling worktrees in ${worktreesDirReal} before removing worktree ${options.sessionId}`
    );
    for (const entry of siblingEntries) {
      if (entry === options.sessionId || !SAFE_SESSION_ID_RE.test(entry)) continue;
      yield* isolateSiblingFailure(
        Effect.gen(function* () {
          const entryDir = path.join(worktreesDirReal, entry);
          if (yield* isSymlink(filesystem, entryDir)) return;
          const siblingRoot = options.worktreeSubdirectory
            ? path.join(entryDir, options.worktreeSubdirectory)
            : entryDir;
          if (yield* isSymlink(filesystem, siblingRoot)) return;
          const stat = yield* optionalFile(filesystem.stat(siblingRoot), undefined);
          if (stat?.type !== 'Directory') return;
          const siblingReal = yield* realPathOrResolved(filesystem, siblingRoot);
          if (matchesVanishingRoot(siblingReal)) return;

          const allowedRoots = [siblingReal, adminWorktreesDir];
          const siblingGitDir = yield* resolveWorktreeGitDir(filesystem, siblingReal);
          if (siblingGitDir && !matchesVanishingRoot(siblingGitDir)) {
            yield* recordAlternatesForGitDir(
              filesystem,
              siblingGitDir,
              allowedRoots,
              seen,
              candidates
            );
          }
          yield* collectSubmoduleWorktreeAlternates(
            filesystem,
            siblingReal,
            allowedRoots,
            0,
            seen,
            candidates
          );
        }),
        undefined,
        `Failed to inspect sibling worktree ${entry} before removing worktree ${options.sessionId}`
      );
    }

    let dissociatedCount = 0;
    for (const candidate of candidates) {
      const dissociated = yield* isolateSiblingFailure(
        Effect.gen(function* () {
          const rawContent = yield* optionalFile(
            filesystem.readFileString(candidate.alternatesPath),
            null
          );
          if (rawContent === null) return false;

          const lines = rawContent.split('\n');
          const objectsDir = path.join(candidate.gitDir, 'objects');
          const keptLines: string[] = [];
          let matched = false;
          let remainingActive = 0;

          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i]!;
            if (i === lines.length - 1 && line === '') continue;
            const parsed = parseAlternateLine(line);
            if (!parsed) {
              keptLines.push(line);
              continue;
            }
            const resolved = yield* realPathOrResolved(
              filesystem,
              path.resolve(objectsDir, parsed)
            );
            if (matchesVanishingRoot(resolved)) {
              matched = true;
              continue;
            }
            remainingActive += 1;
            keptLines.push(line);
          }

          if (!matched) return false;

          yield* git.run({
            args: ['--git-dir', candidate.gitDir, 'repack', '-a', '-d', '-q'],
            cwd: candidate.gitDir,
          });

          if (remainingActive === 0) {
            yield* optionalFile(filesystem.remove(candidate.alternatesPath), undefined);
          } else {
            const tmpPath = `${candidate.alternatesPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
            yield* filesystem.writeFileString(tmpPath, `${keptLines.join('\n')}\n`).pipe(
              Effect.andThen(filesystem.rename(tmpPath, candidate.alternatesPath)),
              Effect.catchCause((cause) =>
                optionalFile(filesystem.remove(tmpPath), undefined).pipe(
                  Effect.andThen(Effect.failCause(Cause.map(cause, filesystemFailure)))
                )
              )
            );
          }
          yield* Effect.logInfo(
            `Dissociated sibling alternates in ${candidate.gitDir} before removing worktree ${options.sessionId}`
          );
          return true;
        }),
        false,
        `Failed to dissociate sibling alternates in ${candidate.gitDir} before removing worktree ${options.sessionId}`
      );
      if (dissociated) dissociatedCount += 1;
    }

    return dissociatedCount;
  }
);
