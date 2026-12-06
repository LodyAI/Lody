import {
  CODE_COLLAB_LIMITS,
  CODE_COLLAB_ON_DEMAND_QUERY_LIMITS,
  isSafeProjectPath,
  type CodeCollabV2CheckPathsOk,
  type CodeCollabV2ListDirEntry,
  type CodeCollabV2ListDirOk,
  type CodeCollabV2SearchFilesOk,
} from '@lody/shared';
import { runCommandTextLegacy } from '@lody/shared/node/process';
import { realpathSync } from 'node:fs';
import { opendir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { mapWithConcurrency } from '../bounded-concurrency';
import {
  buildPrecomputedFileSearchIndex,
  searchPrecomputedFilePaths,
  type PrecomputedFileSearchIndex,
} from '../local-project-file-search';
import { closeDirectoryQuietly } from './directory-handle';
import {
  createGitIgnoreScanFilter,
  normalizeGitPath,
  pathSegmentComparisonKey,
} from './file-index-scan-core';
import {
  CODE_COLLAB_IGNORED_DIRECTORY_NAMES,
  isInCodeCollabIgnoredDirectory,
} from './workspace-watch-path-policy';

const SEARCH_INDEX_TTL_MS = 60_000;
const SEARCH_INDEX_MAX_ROOTS = 16;
const GIT_LS_FILES_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const GIT_LS_FILES_TIMEOUT_MS = 20_000;
const CHECK_PATHS_CONCURRENCY = 16;

type CanonicalWorkspaceRoot = string & { readonly __brand: 'CanonicalWorkspaceRoot' };

async function resolveCanonicalWorkspaceRoot(rawRoot: string): Promise<CanonicalWorkspaceRoot> {
  return (await realpath(path.resolve(rawRoot))) as CanonicalWorkspaceRoot;
}

type CachedRootSearchIndex = {
  readonly createdAtMs: number;
  readonly promise: Promise<PrecomputedFileSearchIndex>;
};

export class WorkspaceFileSearchCache {
  private readonly byCanonicalRoot = new Map<string, CachedRootSearchIndex>();
  private readonly aliasToCanonical = new Map<string, string>();

  constructor(private readonly now: () => number = Date.now) {}

  invalidateRoot(rootPath: string): void {
    const resolved = path.resolve(rootPath);
    const mapped = this.aliasToCanonical.get(resolved);
    if (mapped) {
      this.byCanonicalRoot.delete(mapped);
    }
    this.byCanonicalRoot.delete(resolved);
    try {
      const canonical = realpathSync(resolved);
      this.byCanonicalRoot.delete(canonical);
    } catch {
      // Directory may already be removed; alias/resolved deletion above suffices.
    }
  }

  clear(): void {
    this.byCanonicalRoot.clear();
    this.aliasToCanonical.clear();
  }

  async search(
    workspaceRoot: string,
    query: string,
    limit: number = CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.defaultSearchLimit
  ): Promise<CodeCollabV2SearchFilesOk> {
    const resolvedRoot = path.resolve(workspaceRoot);
    const canonicalRoot = await resolveCanonicalWorkspaceRoot(resolvedRoot);
    if (resolvedRoot !== canonicalRoot) {
      this.aliasToCanonical.set(resolvedRoot, canonicalRoot);
    }
    const boundedLimit = Math.max(
      1,
      Math.min(Math.trunc(limit), CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.maxSearchLimit)
    );
    const index = await this.getOrBuildIndex(canonicalRoot);
    return {
      status: 'ok',
      paths: searchPrecomputedFilePaths(index, query, boundedLimit),
      truncated: index.truncated,
    };
  }

  private async getOrBuildIndex(
    canonicalRoot: CanonicalWorkspaceRoot
  ): Promise<PrecomputedFileSearchIndex> {
    const nowMs = this.now();
    const existing = this.byCanonicalRoot.get(canonicalRoot);
    if (existing && nowMs - existing.createdAtMs <= SEARCH_INDEX_TTL_MS) {
      // LRU touch
      this.byCanonicalRoot.delete(canonicalRoot);
      this.byCanonicalRoot.set(canonicalRoot, existing);
      return await existing.promise;
    }

    const promise = buildWorkspaceSearchIndex(canonicalRoot);
    const entry: CachedRootSearchIndex = { createdAtMs: nowMs, promise };
    this.byCanonicalRoot.delete(canonicalRoot);
    this.byCanonicalRoot.set(canonicalRoot, entry);
    while (this.byCanonicalRoot.size > SEARCH_INDEX_MAX_ROOTS) {
      const oldest = this.byCanonicalRoot.keys().next().value;
      if (oldest === undefined) break;
      this.byCanonicalRoot.delete(oldest);
      for (const [alias, canonical] of this.aliasToCanonical) {
        if (canonical === oldest) this.aliasToCanonical.delete(alias);
      }
    }
    try {
      return await promise;
    } catch (error) {
      if (this.byCanonicalRoot.get(canonicalRoot) === entry) {
        this.byCanonicalRoot.delete(canonicalRoot);
      }
      throw error;
    }
  }
}

type GitLsFilesResult =
  | { readonly status: 'ok'; readonly stdout: string }
  | { readonly status: 'not_git' }
  | { readonly status: 'failed'; readonly message: string };

async function runGitLsFilesCommand(
  cwd: CanonicalWorkspaceRoot,
  args: readonly string[]
): Promise<GitLsFilesResult> {
  try {
    const result = await runCommandTextLegacy({
      command: 'git',
      args: ['-C', cwd, ...args],
      maxOutputBytes: GIT_LS_FILES_MAX_BUFFER_BYTES,
      timeout: GIT_LS_FILES_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      check: 'none',
    });
    if (result.code === 0) return { status: 'ok', stdout: result.stdout };
    if (result.code === 128) return { status: 'not_git' };
    return {
      status: 'failed',
      message: `git ls-files exited with code ${result.code ?? 'signal'}`,
    };
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { readonly code?: unknown }).code
        : undefined;
    if (code === 'ENOENT') return { status: 'not_git' };
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : 'git ls-files failed',
    };
  }
}

async function listPathsFromGit(
  canonicalRoot: CanonicalWorkspaceRoot,
  maxFiles: number
): Promise<
  | { readonly status: 'ok'; readonly paths: string[]; readonly truncated: boolean }
  | { readonly status: 'not_git' }
  | { readonly status: 'failed'; readonly message: string }
> {
  const [tracked, untracked, deleted] = await Promise.all([
    runGitLsFilesCommand(canonicalRoot, ['ls-files', '-z', '--cached', '--deduplicate', '--', '.']),
    runGitLsFilesCommand(canonicalRoot, [
      'ls-files',
      '-z',
      '--others',
      '--exclude-standard',
      '--',
      '.',
    ]),
    runGitLsFilesCommand(canonicalRoot, ['ls-files', '-z', '--deleted', '--', '.']),
  ]);
  if (tracked.status === 'not_git' || untracked.status === 'not_git') {
    return { status: 'not_git' };
  }
  if (tracked.status === 'failed') return tracked;
  if (untracked.status === 'failed') return untracked;

  const deletedSet = new Set<string>();
  if (deleted.status === 'ok' && deleted.stdout.length > 0) {
    for (const raw of deleted.stdout.split('\0')) {
      if (!raw) continue;
      deletedSet.add(normalizeGitPath(raw));
    }
  }

  const deduped = new Set<string>();
  let truncated = false;
  for (const raw of tracked.stdout.split('\0')) {
    if (!raw) continue;
    const normalized = normalizeGitPath(raw);
    if (!isSafeProjectPath(normalized) || deletedSet.has(normalized)) continue;
    if (deduped.size >= maxFiles) {
      truncated = true;
      break;
    }
    deduped.add(normalized);
  }
  if (!truncated) {
    for (const raw of untracked.stdout.split('\0')) {
      if (!raw) continue;
      const normalized = normalizeGitPath(raw);
      if (!isSafeProjectPath(normalized) || isInCodeCollabIgnoredDirectory(normalized)) continue;
      if (deduped.has(normalized)) continue;
      if (deduped.size >= maxFiles) {
        truncated = true;
        break;
      }
      deduped.add(normalized);
    }
  }

  return { status: 'ok', paths: [...deduped], truncated };
}

async function listPathsByWalk(
  canonicalRoot: CanonicalWorkspaceRoot,
  maxFiles: number
): Promise<{ readonly paths: string[]; readonly truncated: boolean }> {
  const paths: string[] = [];
  let truncated = false;
  const ignoreFilter = await createGitIgnoreScanFilter(canonicalRoot);
  const queue: Array<{ readonly abs: string; readonly rel: string }> = [
    { abs: canonicalRoot, rel: '' },
  ];
  let processed = 0;

  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!;
    let dir: Awaited<ReturnType<typeof opendir>>;
    try {
      dir = await opendir(current.abs);
    } catch {
      continue;
    }
    const rawEntries: Array<{
      readonly name: string;
      readonly isDirectory: boolean;
      readonly isFile: boolean;
      readonly isSymlink: boolean;
    }> = [];
    try {
      for await (const entry of dir) {
        if (!entry.name || entry.name === '.' || entry.name === '..') continue;
        const isDirectory = entry.isDirectory();
        if (isDirectory && CODE_COLLAB_IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
        rawEntries.push({
          name: entry.name,
          isDirectory,
          isFile: entry.isFile(),
          isSymlink: entry.isSymbolicLink(),
        });
      }
    } finally {
      await closeDirectoryQuietly(dir);
    }

    const ignored = ignoreFilter
      ? await ignoreFilter.ignoredEntryNames(
          current.rel,
          rawEntries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory }))
        )
      : undefined;

    for (const entry of rawEntries) {
      processed += 1;
      if (processed % 1_000 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (ignored?.has(entry.name)) continue;
      const rel = (current.rel ? `${current.rel}/${entry.name}` : entry.name).normalize('NFC');
      if (entry.isDirectory) {
        queue.push({ abs: path.join(current.abs, entry.name), rel });
      } else if (entry.isFile) {
        if (paths.length >= maxFiles) {
          truncated = true;
          break;
        }
        paths.push(rel);
      } else if (entry.isSymlink) {
        try {
          const linked = await realpath(path.join(current.abs, entry.name));
          if (!isWithinCanonicalRoot(canonicalRoot, linked)) continue;
          const linkedRel = path.relative(canonicalRoot, linked).split(path.sep).join('/');
          if (hasGitMetadataSegment(linkedRel)) continue;
          if (paths.length >= maxFiles) {
            truncated = true;
            break;
          }
          paths.push(rel);
        } catch {
          // Skip dangling or unreadable symlinks.
        }
      }
    }
  }

  return { paths, truncated };
}

async function buildWorkspaceSearchIndex(
  canonicalRoot: CanonicalWorkspaceRoot
): Promise<PrecomputedFileSearchIndex> {
  const maxFiles = CODE_COLLAB_LIMITS.maxSupportedFiles;
  const gitResult = await listPathsFromGit(canonicalRoot, maxFiles);
  if (gitResult.status === 'ok') {
    return buildPrecomputedFileSearchIndex(gitResult.paths, gitResult.truncated);
  }
  if (gitResult.status === 'failed') {
    throw Object.assign(new Error(gitResult.message), { code: 'transient_io' });
  }
  const listed = await listPathsByWalk(canonicalRoot, maxFiles);
  return buildPrecomputedFileSearchIndex(listed.paths, listed.truncated);
}

function isWithinCanonicalRoot(canonicalRoot: CanonicalWorkspaceRoot, targetPath: string): boolean {
  const rel = path.relative(canonicalRoot, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function hasGitMetadataSegment(relativePath: string): boolean {
  if (!relativePath) return false;
  return relativePath
    .replaceAll('\\', '/')
    .split('/')
    .some((segment) => segment.toLowerCase() === '.git');
}

function normalizeOnDemandRelativeDirPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed === '' || trimmed === '.') return '';
  if (trimmed.includes('\0')) return null;
  const normalized = trimmed
    .replace(/\\/gu, '/')
    .replace(/\/{2,}/gu, '/')
    .replace(/\/+$/u, '');
  if (!normalized || normalized === '.') return '';
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return null;
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  return normalized.normalize('NFC');
}

export async function listWorkspaceDirectoryOnDemand(args: {
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly limit?: number;
  readonly cursor?: string;
}): Promise<CodeCollabV2ListDirOk> {
  const normalizedRel = normalizeOnDemandRelativeDirPath(args.relativePath);
  if (normalizedRel === null || hasGitMetadataSegment(normalizedRel)) {
    throw Object.assign(new Error('Invalid directory path.'), { code: 'invalid_path' });
  }
  const canonicalRoot = await resolveCanonicalWorkspaceRoot(args.workspaceRoot);
  const targetPath = normalizedRel ? path.resolve(canonicalRoot, normalizedRel) : canonicalRoot;
  if (!isWithinCanonicalRoot(canonicalRoot, targetPath)) {
    throw Object.assign(new Error('Directory path escapes workspace root.'), {
      code: 'invalid_path',
    });
  }
  const canonicalTarget = await realpath(targetPath);
  if (!isWithinCanonicalRoot(canonicalRoot, canonicalTarget)) {
    throw Object.assign(new Error('Directory path escapes workspace root.'), {
      code: 'invalid_path',
    });
  }
  const canonicalRelCheck = path.relative(canonicalRoot, canonicalTarget).split(path.sep).join('/');
  if (hasGitMetadataSegment(canonicalRelCheck)) {
    throw Object.assign(new Error('Invalid directory path.'), { code: 'invalid_path' });
  }
  const targetStat = await stat(canonicalTarget);
  if (!targetStat.isDirectory()) {
    throw Object.assign(new Error('Path is not a directory.'), { code: 'invalid_path' });
  }

  const limit = Math.max(
    1,
    Math.min(
      Math.trunc(args.limit ?? CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.defaultListDirLimit),
      CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.maxListDirLimit
    )
  );
  let offset = 0;
  if (args.cursor !== undefined) {
    const parsedOffset = Number(args.cursor);
    if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
      throw Object.assign(new Error('Invalid directory cursor.'), { code: 'invalid_path' });
    }
    offset = parsedOffset;
  }

  const ignoreFilter = await createGitIgnoreScanFilter(canonicalRoot);
  const dir = await opendir(canonicalTarget);
  const rawEntries: Array<{
    readonly name: string;
    readonly kind: CodeCollabV2ListDirEntry['kind'];
    readonly isDirectory: boolean;
  }> = [];
  try {
    for await (const entry of dir) {
      if (!entry.name || entry.name === '.' || entry.name === '..') continue;
      if (entry.isDirectory()) {
        if (CODE_COLLAB_IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
        rawEntries.push({ name: entry.name.normalize('NFC'), kind: 'dir', isDirectory: true });
      } else if (entry.isFile()) {
        rawEntries.push({ name: entry.name.normalize('NFC'), kind: 'file', isDirectory: false });
      } else if (entry.isSymbolicLink()) {
        try {
          const linked = await realpath(path.join(canonicalTarget, entry.name));
          if (!isWithinCanonicalRoot(canonicalRoot, linked)) continue;
          const linkedRel = path.relative(canonicalRoot, linked).split(path.sep).join('/');
          if (hasGitMetadataSegment(linkedRel)) continue;
          const linkedStat = await stat(linked);
          if (linkedStat.isDirectory()) {
            rawEntries.push({ name: entry.name.normalize('NFC'), kind: 'dir', isDirectory: true });
          } else if (linkedStat.isFile()) {
            rawEntries.push({
              name: entry.name.normalize('NFC'),
              kind: 'file',
              isDirectory: false,
            });
          } else {
            rawEntries.push({
              name: entry.name.normalize('NFC'),
              kind: 'symlink',
              isDirectory: false,
            });
          }
        } catch {
          // Omit dangling or unreadable symlinks whose target containment cannot be verified.
        }
      } else {
        rawEntries.push({ name: entry.name.normalize('NFC'), kind: 'special', isDirectory: false });
      }
    }
  } finally {
    await closeDirectoryQuietly(dir);
  }

  const canonicalRel = path.relative(canonicalRoot, canonicalTarget).split(path.sep).join('/');
  const ignoredNames = ignoreFilter
    ? await ignoreFilter.ignoredEntryNames(
        canonicalRel,
        rawEntries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory }))
      )
    : undefined;

  const visible: CodeCollabV2ListDirEntry[] = [];
  for (const entry of rawEntries) {
    if (ignoredNames?.has(entry.name)) continue;
    visible.push({ name: entry.name, kind: entry.kind });
  }

  visible.sort((left, right) => {
    const leftDir = left.kind === 'dir' ? 0 : 1;
    const rightDir = right.kind === 'dir' ? 0 : 1;
    if (leftDir !== rightDir) return leftDir - rightDir;
    const keyOrder = pathSegmentComparisonKey(left.name).localeCompare(
      pathSegmentComparisonKey(right.name)
    );
    return keyOrder === 0 ? left.name.localeCompare(right.name) : keyOrder;
  });

  const page = visible.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const truncated = nextOffset < visible.length;
  return {
    status: 'ok',
    path: normalizedRel,
    entries: page,
    truncated,
    ...(truncated ? { nextCursor: String(nextOffset) } : {}),
  };
}

export async function checkWorkspacePathsOnDemand(args: {
  readonly workspaceRoot: string;
  readonly paths: readonly string[];
}): Promise<CodeCollabV2CheckPathsOk> {
  const canonicalRoot = await resolveCanonicalWorkspaceRoot(args.workspaceRoot);
  const uniquePaths = [...new Set(args.paths)].slice(
    0,
    CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.maxCheckPaths
  );
  const existing: string[] = [];
  const directories: string[] = [];

  await mapWithConcurrency(uniquePaths, CHECK_PATHS_CONCURRENCY, async (rawPath) => {
    if (rawPath.includes('\0')) return;
    const stripped = rawPath.replace(/\\/gu, '/').replace(/\/+$/u, '');
    if (!isSafeProjectPath(stripped) || hasGitMetadataSegment(stripped)) return;
    const candidate = path.resolve(canonicalRoot, stripped);
    if (!isWithinCanonicalRoot(canonicalRoot, candidate)) return;
    try {
      const target = await realpath(candidate);
      if (!isWithinCanonicalRoot(canonicalRoot, target)) return;
      const targetRel = path.relative(canonicalRoot, target).split(path.sep).join('/');
      if (hasGitMetadataSegment(targetRel)) return;
      const targetInfo = await stat(target);
      if (targetInfo.isFile()) {
        existing.push(rawPath);
      } else if (targetInfo.isDirectory()) {
        directories.push(rawPath);
      }
    } catch {
      // Missing or unreadable path simply stays absent from `existing`/`directories`.
    }
  });

  return {
    status: 'ok',
    existing,
    ...(directories.length > 0 ? { directories } : {}),
  };
}
