import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type {
  MemoryStorageDeleteOptions,
  MemoryStorageEntry,
  MemoryStorageMoveOptions,
  MemoryStorageReadResult,
  MemoryStorageSearchHit,
  MemoryStorageSearchOptions,
  MemoryStorageStat,
  MemoryStorageWriteOptions,
  MemoryStorageWriteResult,
} from '@lody/cloud-api';
import {
  MEMORY_FILE_MAX_BYTES,
  MEMORY_INDEX_FILE,
  MEMORY_SOUL_FILE,
  extractMemoryWikiLinks,
  isValidMemoryRepoId,
  parseMemoryEntryMetadata,
  validateMemoryPrefix,
  validateMemoryRelativePath,
  type MemoryRepoCommit,
  type MemoryRepoId,
  type WorkspaceId,
} from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { runCommandTextLegacy } from '@lody/shared/node/process';
import { appendGitConfigEnvOverlay } from '@/lib/git/git-config-env';
import { toShared } from '@/platform/process-options';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import { MemoryRepoError, type LocalGitRunner, type MemoryRepoBackend } from './types';

export const MEMORIES_DIR_NAME = 'memories';

const REVISIONS_FILE_NAME = 'lody-memory-revisions.json';
const TEMP_FILE_PREFIX = '.lody-tmp-';
const GIT_AUTHOR_NAME = 'Lody Memory';
const GIT_AUTHOR_EMAIL = 'memory@lody.local';
const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_GIT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_HISTORY_LIMIT = 20;
const MAX_HISTORY_LIMIT = 50;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const OBJECT_HASH_PATTERN = /^[0-9a-f]{40,64}$/i;
const MAX_SEARCH_SNIPPET_LENGTH = 400;
const MAX_LINE_COUNT_BONUS = 20;

const INHERITED_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
] as const;

const RevisionRecordSchema = z.object({
  revision: z.number().int().positive(),
  sha256: z.string(),
  updatedAt: z.number().finite().nonnegative(),
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
});

const RevisionIndexSchema = z.record(z.string(), RevisionRecordSchema);

type RevisionRecord = z.infer<typeof RevisionRecordSchema>;
type RevisionIndex = Record<string, RevisionRecord>;

interface EffectiveRevision {
  readonly revision: number;
  readonly updatedAt: number;
  readonly tags?: string[];
  readonly description?: string;
}

interface ResolvedSafePath {
  readonly relPath: string;
  readonly absPath: string;
  readonly exists: boolean;
  readonly stat: Stats | null;
}

interface ParsedLsTreeBlob {
  readonly mode: '100644' | '100755';
  readonly objectHash: string;
  readonly path: string;
}

/** Options for constructing a `LocalFsMemoryBackend`. */
export interface LocalFsMemoryBackendOptions {
  readonly repoDir: string;
  readonly now?: () => number;
  readonly runGit?: LocalGitRunner;
  readonly logger?: Logger;
}

/** Initial files optionally populated when initializing a local Lody Memory repository. */
export interface LocalMemoryInitOptions {
  readonly soul?: string;
  readonly index?: string;
  readonly files?: Readonly<Record<string, string>>;
}

const repoMutexes = new Map<string, Promise<void>>();

/** Returns the root directory that stores local Lody Memory repositories. */
export function getMemoriesRootDir(dataDir?: string): string {
  return path.join(dataDir ?? getLodyDataDir(), MEMORIES_DIR_NAME);
}

const SAFE_WORKSPACE_DIR_SEGMENT_PATTERN = /^[^\s/\\:\x00-\x1f\x7f]{1,128}$/;

/** Returns the validated directory path for a single local Lody Memory repository isolated by workspace. */
export function getMemoryRepoDir(
  workspaceId: WorkspaceId | string,
  memoryId: MemoryRepoId,
  dataDir?: string
): string {
  const trimmedWorkspaceId = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  if (
    !trimmedWorkspaceId ||
    trimmedWorkspaceId === '.' ||
    trimmedWorkspaceId === '..' ||
    !SAFE_WORKSPACE_DIR_SEGMENT_PATTERN.test(trimmedWorkspaceId)
  ) {
    throw new MemoryRepoError('invalid_path', `Invalid workspace ID: ${String(workspaceId)}`);
  }
  if (!isValidMemoryRepoId(memoryId)) {
    throw new MemoryRepoError('invalid_path', `Invalid memory repository ID: ${String(memoryId)}`);
  }
  return path.join(getMemoriesRootDir(dataDir), trimmedWorkspaceId, memoryId);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new MemoryRepoError('unavailable', 'Memory operation aborted');
  }
}

function isFsCode(error: unknown, ...codes: readonly string[]): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && codes.includes(code);
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function toTimestamp(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function areOptionalStringArraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined
): boolean {
  const leftLen = left?.length ?? 0;
  const rightLen = right?.length ?? 0;
  if (leftLen !== rightLen) return false;
  for (let index = 0; index < leftLen; index += 1) {
    if (left?.[index] !== right?.[index]) return false;
  }
  return true;
}

function computeEffectiveRevision(
  entry: RevisionRecord | undefined,
  sha256: string,
  mtimeMs: number
): EffectiveRevision {
  if (entry && entry.sha256 === sha256) {
    return {
      revision: entry.revision,
      updatedAt: entry.updatedAt,
      ...(entry.tags ? { tags: [...entry.tags] } : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
    };
  }
  return {
    revision: (entry?.revision ?? 0) + 1,
    updatedAt: toTimestamp(mtimeMs),
    ...(entry?.tags ? { tags: [...entry.tags] } : {}),
    ...(entry?.description !== undefined ? { description: entry.description } : {}),
  };
}

function assertExpectedRevision(
  expectedRevision: number | undefined,
  exists: boolean,
  currentRevision: number | undefined,
  relPath: string
): void {
  if (expectedRevision === undefined || expectedRevision === -1) return;
  if (expectedRevision === 0) {
    if (exists) {
      throw new MemoryRepoError(
        'conflict',
        `Memory file already exists: ${relPath}`,
        currentRevision
      );
    }
    return;
  }
  if (!exists || currentRevision !== expectedRevision) {
    const actual = currentRevision ?? 0;
    throw new MemoryRepoError(
      'conflict',
      `Revision mismatch for ${relPath}: expected ${expectedRevision}, got ${actual}`,
      actual
    );
  }
}

function assertValidRelativePath(rawPath: string): string {
  const validated = validateMemoryRelativePath(rawPath);
  if (!validated.ok) {
    throw new MemoryRepoError('invalid_path', validated.error);
  }
  return validated.path;
}

function assertValidPrefix(rawPrefix?: string): string {
  const validated = validateMemoryPrefix(rawPrefix);
  if (!validated.ok) {
    throw new MemoryRepoError('invalid_path', validated.error);
  }
  return validated.prefix;
}

function assertWithinMaxBytes(byteLength: number, relPath: string): void {
  if (byteLength > MEMORY_FILE_MAX_BYTES) {
    throw new MemoryRepoError(
      'payload_too_large',
      `Memory file ${relPath} exceeds ${MEMORY_FILE_MAX_BYTES} bytes`
    );
  }
}

function assertValidCommitSha(sha: string): string {
  if (!COMMIT_SHA_PATTERN.test(sha)) {
    throw new MemoryRepoError('invalid_path', 'Invalid commit SHA');
  }
  return sha;
}

function parseLsTreeRecord(record: string): {
  readonly mode: string;
  readonly type: string;
  readonly objectHash: string;
  readonly path: string;
} {
  const tabIndex = record.indexOf('\t');
  if (tabIndex === -1) {
    throw new MemoryRepoError('unavailable', 'Unexpected git ls-tree output');
  }
  const header = record.slice(0, tabIndex).split(' ');
  if (header.length !== 3) {
    throw new MemoryRepoError('unavailable', 'Unexpected git ls-tree output');
  }
  const [mode, type, objectHash] = header;
  const entryPath = record.slice(tabIndex + 1);
  if (!mode || !type || !objectHash || !OBJECT_HASH_PATTERN.test(objectHash)) {
    throw new MemoryRepoError('unavailable', 'Unexpected git ls-tree output');
  }
  return { mode, type, objectHash, path: entryPath };
}

function assertRegularTreeBlob(entry: {
  readonly mode: string;
  readonly type: string;
  readonly objectHash: string;
  readonly path: string;
}): ParsedLsTreeBlob {
  const relPath = assertValidRelativePath(entry.path);
  if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
    throw new MemoryRepoError('invalid_path', 'Only regular files can be restored');
  }
  return {
    mode: entry.mode,
    objectHash: entry.objectHash,
    path: relPath,
  };
}

async function readFileNoFollow(absPath: string): Promise<Buffer> {
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(absPath, fsConstants.O_RDONLY | noFollowFlag);
    return await handle.readFile();
  } finally {
    if (handle) {
      await handle.close();
    }
  }
}

async function writeFileAtomic(absPath: string, data: Buffer): Promise<void> {
  const parentDir = path.dirname(absPath);
  await fs.mkdir(parentDir, { recursive: true });
  const tempPath = path.join(parentDir, `${TEMP_FILE_PREFIX}${randomUUID()}`);
  try {
    await fs.writeFile(tempPath, data);
    await fs.rename(tempPath, absPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function buildNameMatcher(pattern: string): (relPath: string) => boolean {
  const normalized = pattern.trim();
  if (normalized.includes('*')) {
    const regexBody = escapeRegExp(normalized).replace(/\*/g, '.*');
    const regex = new RegExp(`^${regexBody}$`, 'i');
    const matchFullPath = normalized.includes('/');
    return (relPath) => regex.test(matchFullPath ? relPath : path.posix.basename(relPath));
  }
  const needle = normalized.toLowerCase();
  return (relPath) => relPath.toLowerCase().includes(needle);
}

function isNothingToCommitOutput(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`.toLowerCase();
  return (
    combined.includes('nothing to commit') ||
    combined.includes('nothing added to commit') ||
    combined.includes('no changes added to commit')
  );
}

function createDefaultGitRunner(logger?: Logger): LocalGitRunner {
  return async ({ cwd, args, signal }) => {
    throwIfAborted(signal);
    const baseEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of INHERITED_GIT_ENV_KEYS) {
      delete baseEnv[key];
    }
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...appendGitConfigEnvOverlay(baseEnv, [
        ['user.name', GIT_AUTHOR_NAME],
        ['user.email', GIT_AUTHOR_EMAIL],
        ['init.defaultBranch', 'main'],
        ['commit.gpgsign', 'false'],
      ]),
      GIT_TERMINAL_PROMPT: '0',
    };
    try {
      const result = await runCommandTextLegacy(
        {
          command: 'git',
          args,
          cwd,
          check: 'none',
          env,
          timeout: DEFAULT_GIT_TIMEOUT_MS,
          maxOutputBytes: DEFAULT_GIT_MAX_OUTPUT_BYTES,
        },
        toShared({ logger, signal })
      );
      return {
        code: result.code ?? 1,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } catch (error) {
      throw new MemoryRepoError('unavailable', `Git command failed: ${formatErrorMessage(error)}`);
    }
  };
}

async function withRepoLock<T>(
  repoDir: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>
): Promise<T> {
  throwIfAborted(signal);
  const key = path.resolve(repoDir);
  const previous = repoMutexes.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  repoMutexes.set(key, tail);
  await previous;
  try {
    throwIfAborted(signal);
    return await fn();
  } finally {
    release();
    if (repoMutexes.get(key) === tail) {
      repoMutexes.delete(key);
    }
  }
}

/** Local filesystem backend for a single Git-backed Lody Memory repository. */
export class LocalFsMemoryBackend implements MemoryRepoBackend {
  readonly repoDir: string;
  private readonly now: () => number;
  private readonly runGit: LocalGitRunner;
  private readonly logger?: Logger;

  constructor(options: LocalFsMemoryBackendOptions) {
    this.repoDir = path.resolve(options.repoDir);
    this.now = options.now ?? (() => Date.now());
    this.runGit = options.runGit ?? createDefaultGitRunner(options.logger);
    this.logger = options.logger;
  }

  /** Returns the resolved absolute path of this local memory repository directory. */
  getLocalPath(): string {
    return this.repoDir;
  }

  /** Lists Git commit history for the repository or a single validated relative file path. */
  async listHistory(
    options?: { readonly path?: string; readonly limit?: number },
    signal?: AbortSignal
  ): Promise<readonly MemoryRepoCommit[]> {
    throwIfAborted(signal);
    const relPath = options?.path !== undefined ? assertValidRelativePath(options.path) : undefined;
    const rawLimit = options?.limit ?? DEFAULT_HISTORY_LIMIT;
    const limit = Number.isFinite(rawLimit)
      ? Math.min(MAX_HISTORY_LIMIT, Math.max(1, Math.floor(rawLimit)))
      : DEFAULT_HISTORY_LIMIT;

    return await withRepoLock(this.repoDir, signal, async () => {
      if (!(await this.hasGitDirUnlocked())) return [];
      if (!(await this.hasHeadCommitUnlocked(signal))) return [];
      const args = [
        'log',
        '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%cI%x1e',
        '-n',
        String(limit),
        ...(relPath !== undefined ? ['--', relPath] : []),
      ];
      const result = await this.execGit(args, signal);
      if (result.code !== 0) {
        throw new MemoryRepoError(
          'unavailable',
          result.stderr.trim() || 'Failed to read memory repository history'
        );
      }
      const commits: MemoryRepoCommit[] = [];
      for (const rawRecord of result.stdout.split('\x1e')) {
        const record = rawRecord.trim();
        if (!record) continue;
        const parts = record.split('\x1f');
        if (parts.length !== 6) continue;
        const [sha, shortSha, message, authorName, authorEmail, timestamp] = parts;
        if (
          !sha ||
          !shortSha ||
          message === undefined ||
          authorName === undefined ||
          authorEmail === undefined ||
          timestamp === undefined
        ) {
          continue;
        }
        commits.push({ sha, shortSha, message, authorName, authorEmail, timestamp });
      }
      return commits;
    });
  }

  /** Restores a single file or the full repository from `sha` as a new forward commit. */
  async revertCommit(
    sha: string,
    options?: { readonly path?: string },
    signal?: AbortSignal
  ): Promise<{ readonly restoredFiles: number }> {
    throwIfAborted(signal);
    const validatedSha = assertValidCommitSha(sha);
    const relPath = options?.path !== undefined ? assertValidRelativePath(options.path) : undefined;
    const shortSha = validatedSha.slice(0, 7);

    return await withRepoLock(this.repoDir, signal, async () => {
      if (!(await this.hasGitDirUnlocked())) {
        throw new MemoryRepoError('not_found', 'Commit not found');
      }
      const verify = await this.execGit(
        ['rev-parse', '--verify', '--quiet', `${validatedSha}^{commit}`],
        signal
      );
      if (verify.code !== 0) {
        throw new MemoryRepoError('not_found', 'Commit not found');
      }
      const commitSha = verify.stdout.trim() || validatedSha;

      if (relPath !== undefined) {
        const treeResult = await this.execGit(['ls-tree', '-z', commitSha, '--', relPath], signal);
        if (treeResult.code !== 0) {
          throw new MemoryRepoError(
            'unavailable',
            treeResult.stderr.trim() || 'Failed to inspect commit tree'
          );
        }
        const matched = treeResult.stdout
          .split('\0')
          .filter((record) => record.length > 0)
          .map(parseLsTreeRecord)
          .find((record) => record.path === relPath);
        if (!matched) {
          if (relPath === MEMORY_INDEX_FILE) {
            throw new MemoryRepoError('invalid_path', 'MEMORY.md cannot be deleted');
          }
          const deleted = await this.deleteUnlocked(relPath, undefined, signal, false);
          if (!deleted.deleted) {
            return { restoredFiles: 0 };
          }
          await this.commitPathsUnlocked([relPath], `Restore ${relPath} from ${shortSha}`, signal);
          return { restoredFiles: 1 };
        }
        const blob = assertRegularTreeBlob(matched);
        await this.assertBlobWithinMaxBytesUnlocked(blob.objectHash, relPath, signal);
        const content = await this.readBlobContentUnlocked(blob.objectHash, relPath, signal);
        const written = await this.writeUnlocked(
          relPath,
          content,
          { mode: 'replace' },
          signal,
          false
        );
        if (!written.changed) {
          return { restoredFiles: 0 };
        }
        await this.commitPathsUnlocked([relPath], `Restore ${relPath} from ${shortSha}`, signal);
        return { restoredFiles: 1 };
      }

      const treeResult = await this.execGit(['ls-tree', '-r', '-z', commitSha], signal);
      if (treeResult.code !== 0) {
        throw new MemoryRepoError(
          'unavailable',
          treeResult.stderr.trim() || 'Failed to inspect commit tree'
        );
      }
      const blobs = treeResult.stdout
        .split('\0')
        .filter((record) => record.length > 0)
        .map((record) => assertRegularTreeBlob(parseLsTreeRecord(record)));
      for (const blob of blobs) {
        await this.assertBlobWithinMaxBytesUnlocked(blob.objectHash, blob.path, signal);
      }
      const targetContents = new Map<string, string>();
      for (const blob of blobs) {
        targetContents.set(
          blob.path,
          await this.readBlobContentUnlocked(blob.objectHash, blob.path, signal)
        );
      }

      const currentEntries = await this.list(undefined, signal);
      const touchedPaths = new Set<string>();
      for (const entry of currentEntries) {
        if (entry.kind !== 'file') continue;
        if (entry.path === MEMORY_INDEX_FILE) continue;
        if (targetContents.has(entry.path)) continue;
        const deleted = await this.deleteUnlocked(entry.path, undefined, signal, false);
        if (deleted.deleted) {
          touchedPaths.add(entry.path);
        }
      }
      for (const [targetPath, content] of targetContents) {
        const written = await this.writeUnlocked(
          targetPath,
          content,
          { mode: 'replace' },
          signal,
          false
        );
        if (written.changed) {
          touchedPaths.add(targetPath);
        }
      }
      if (touchedPaths.size > 0) {
        await this.commitPathsUnlocked(
          [...touchedPaths],
          `Restore repository from ${shortSha}`,
          signal
        );
      }
      return { restoredFiles: touchedPaths.size };
    });
  }

  /** Permanently removes the validated local repository directory without following symlinks. */
  async removeLocalDirectory(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const memoryId = path.basename(this.repoDir);
    if (!isValidMemoryRepoId(memoryId)) {
      throw new MemoryRepoError('invalid_path', `Invalid memory repository ID: ${memoryId}`);
    }
    await withRepoLock(this.repoDir, signal, async () => {
      let dirStat: Stats;
      try {
        dirStat = await fs.lstat(this.repoDir);
      } catch (error) {
        if (isFsCode(error, 'ENOENT', 'ENOTDIR')) return;
        throw new MemoryRepoError(
          'unavailable',
          `Failed to inspect memory repository: ${formatErrorMessage(error)}`
        );
      }
      if (dirStat.isSymbolicLink()) {
        throw new MemoryRepoError(
          'invalid_path',
          'Symbolic links are not permitted in Lody Memory'
        );
      }
      if (!dirStat.isDirectory()) {
        throw new MemoryRepoError(
          'invalid_path',
          'Memory repository root must be a real directory'
        );
      }
      const realRoot = await fs.realpath(path.dirname(this.repoDir));
      const realDir = await fs.realpath(this.repoDir);
      if (realDir === realRoot || !realDir.startsWith(realRoot + path.sep)) {
        throw new MemoryRepoError('invalid_path', 'Memory path escapes repository root');
      }
      await fs.rm(this.repoDir, { recursive: true, force: true });
    });
  }

  /** Ensures the repository directory and `.git` exist, seeding missing initial files in one commit. */
  async ensureInitialized(initial?: LocalMemoryInitOptions, signal?: AbortSignal): Promise<void> {
    const initialEntries = new Map<string, Buffer>();
    if (initial?.files) {
      for (const [rawPath, content] of Object.entries(initial.files)) {
        const relPath = assertValidRelativePath(rawPath);
        const buffer = Buffer.from(content, 'utf8');
        assertWithinMaxBytes(buffer.byteLength, relPath);
        initialEntries.set(relPath, buffer);
      }
    }
    if (initial?.soul !== undefined) {
      const buffer = Buffer.from(initial.soul, 'utf8');
      assertWithinMaxBytes(buffer.byteLength, MEMORY_SOUL_FILE);
      initialEntries.set(MEMORY_SOUL_FILE, buffer);
    }
    if (initial?.index !== undefined) {
      const buffer = Buffer.from(initial.index, 'utf8');
      assertWithinMaxBytes(buffer.byteLength, MEMORY_INDEX_FILE);
      initialEntries.set(MEMORY_INDEX_FILE, buffer);
    }

    await withRepoLock(this.repoDir, signal, async () => {
      await this.ensureGitDirUnlocked(signal);
      if (initialEntries.size === 0) return;
      const revisions = await this.loadRevisionIndexUnlocked();
      const touchedPaths: string[] = [];
      for (const [relPath, buffer] of initialEntries) {
        const resolved = await this.resolveSafePath(relPath, {
          allowMissing: true,
          rejectNonDirParent: true,
        });
        if (resolved.exists) continue;
        await writeFileAtomic(resolved.absPath, buffer);
        revisions[relPath] = {
          revision: 1,
          sha256: sha256Hex(buffer),
          updatedAt: this.now(),
        };
        touchedPaths.push(relPath);
      }
      if (touchedPaths.length === 0) return;
      await this.saveRevisionIndexUnlocked(revisions);
      const hasHead = await this.hasHeadCommitUnlocked(signal);
      await this.commitPathsUnlocked(
        touchedPaths,
        hasHead ? 'Update initial Lody Memory files' : 'Initialize Lody Memory',
        signal
      );
    });
  }

  async stat(filePath: string, signal?: AbortSignal): Promise<MemoryStorageStat | null> {
    throwIfAborted(signal);
    const relPath = assertValidRelativePath(filePath);
    const resolved = await this.resolveSafePath(relPath, { allowMissing: true });
    if (!resolved.exists || !resolved.stat) return null;
    if (resolved.stat.isDirectory()) {
      return {
        path: relPath,
        kind: 'directory',
        sizeBytes: 0,
        revision: 0,
        updatedAt: toTimestamp(resolved.stat.mtimeMs),
      };
    }
    if (!resolved.stat.isFile()) return null;
    try {
      const buffer = await readFileNoFollow(resolved.absPath);
      const sha256 = sha256Hex(buffer);
      const revisions = await this.loadRevisionIndexUnlocked();
      const effective = computeEffectiveRevision(revisions[relPath], sha256, resolved.stat.mtimeMs);
      return {
        path: relPath,
        kind: 'file',
        sizeBytes: buffer.byteLength,
        revision: effective.revision,
        updatedAt: effective.updatedAt,
        sha256,
        ...(effective.tags ? { tags: effective.tags } : {}),
        ...(effective.description !== undefined ? { description: effective.description } : {}),
      };
    } catch (error) {
      if (isFsCode(error, 'ENOENT', 'ENOTDIR')) return null;
      if (isFsCode(error, 'ELOOP')) {
        throw new MemoryRepoError(
          'invalid_path',
          'Symbolic links are not permitted in Lody Memory'
        );
      }
      throw new MemoryRepoError(
        'unavailable',
        `Failed to inspect memory file ${relPath}: ${formatErrorMessage(error)}`
      );
    }
  }

  async list(prefix?: string, signal?: AbortSignal): Promise<readonly MemoryStorageEntry[]> {
    throwIfAborted(signal);
    const normalizedPrefix = assertValidPrefix(prefix);
    let startDir: string;
    if (normalizedPrefix === '') {
      let rootStat: Stats;
      try {
        rootStat = await fs.lstat(this.repoDir);
      } catch (error) {
        if (isFsCode(error, 'ENOENT', 'ENOTDIR')) return [];
        throw new MemoryRepoError(
          'unavailable',
          `Failed to inspect memory repository: ${formatErrorMessage(error)}`
        );
      }
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new MemoryRepoError(
          'invalid_path',
          'Memory repository root must be a real directory'
        );
      }
      startDir = this.repoDir;
    } else {
      const resolved = await this.resolveSafePath(normalizedPrefix, { allowMissing: true });
      if (!resolved.exists || !resolved.stat?.isDirectory()) return [];
      startDir = resolved.absPath;
    }

    const revisions = await this.loadRevisionIndexUnlocked();
    const entries: MemoryStorageEntry[] = [];
    const stack: Array<{ readonly absDir: string; readonly relPrefix: string }> = [
      { absDir: startDir, relPrefix: normalizedPrefix },
    ];

    while (stack.length > 0) {
      throwIfAborted(signal);
      const current = stack.pop();
      if (!current) continue;
      let dirEntries;
      try {
        dirEntries = await fs.readdir(current.absDir, { withFileTypes: true });
      } catch (error) {
        if (isFsCode(error, 'ENOENT', 'ENOTDIR')) continue;
        throw new MemoryRepoError(
          'unavailable',
          `Failed to list memory directory: ${formatErrorMessage(error)}`
        );
      }
      for (const dirent of dirEntries) {
        if (dirent.isSymbolicLink()) continue;
        const lowerName = dirent.name.toLowerCase();
        if (lowerName === '.git' || lowerName === '.history') continue;
        if (dirent.name.startsWith(TEMP_FILE_PREFIX)) continue;
        const childRel = current.relPrefix ? `${current.relPrefix}/${dirent.name}` : dirent.name;
        const childAbs = path.join(current.absDir, dirent.name);
        if (dirent.isDirectory()) {
          let dirStat: Stats;
          try {
            dirStat = await fs.lstat(childAbs);
          } catch (error) {
            if (isFsCode(error, 'ENOENT', 'ENOTDIR')) continue;
            throw error;
          }
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
          entries.push({
            path: childRel,
            kind: 'directory',
            sizeBytes: 0,
            updatedAt: toTimestamp(dirStat.mtimeMs),
          });
          stack.push({ absDir: childAbs, relPrefix: childRel });
        } else if (dirent.isFile()) {
          let fileStat: Stats;
          try {
            fileStat = await fs.lstat(childAbs);
          } catch (error) {
            if (isFsCode(error, 'ENOENT', 'ENOTDIR')) continue;
            throw error;
          }
          if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
          const record = revisions[childRel];
          entries.push({
            path: childRel,
            kind: 'file',
            sizeBytes: fileStat.size,
            updatedAt: record?.updatedAt ?? toTimestamp(fileStat.mtimeMs),
            ...(record ? { revision: record.revision } : {}),
            ...(record?.tags ? { tags: [...record.tags] } : {}),
            ...(record?.description !== undefined ? { description: record.description } : {}),
          });
        }
      }
    }

    entries.sort((left, right) => compareCodeUnits(left.path, right.path));
    return entries;
  }

  async read(filePath: string, signal?: AbortSignal): Promise<MemoryStorageReadResult> {
    throwIfAborted(signal);
    const relPath = assertValidRelativePath(filePath);
    const resolved = await this.resolveSafePath(relPath, { allowMissing: false });
    if (!resolved.stat?.isFile()) {
      throw new MemoryRepoError('invalid_path', `Memory path is a directory: ${relPath}`);
    }
    try {
      const buffer = await readFileNoFollow(resolved.absPath);
      const sha256 = sha256Hex(buffer);
      const revisions = await this.loadRevisionIndexUnlocked();
      const effective = computeEffectiveRevision(revisions[relPath], sha256, resolved.stat.mtimeMs);
      return {
        path: relPath,
        content: buffer.toString('utf8'),
        sizeBytes: buffer.byteLength,
        revision: effective.revision,
        updatedAt: effective.updatedAt,
        sha256,
        ...(effective.tags ? { tags: effective.tags } : {}),
        ...(effective.description !== undefined ? { description: effective.description } : {}),
      };
    } catch (error) {
      if (isFsCode(error, 'ENOENT', 'ENOTDIR')) {
        throw new MemoryRepoError('not_found', `Memory file not found: ${relPath}`);
      }
      if (isFsCode(error, 'ELOOP')) {
        throw new MemoryRepoError(
          'invalid_path',
          'Symbolic links are not permitted in Lody Memory'
        );
      }
      throw new MemoryRepoError(
        'unavailable',
        `Failed to read memory file ${relPath}: ${formatErrorMessage(error)}`
      );
    }
  }

  async write(
    filePath: string,
    content: string,
    options?: MemoryStorageWriteOptions,
    signal?: AbortSignal
  ): Promise<MemoryStorageWriteResult> {
    assertValidRelativePath(filePath);
    return await withRepoLock(this.repoDir, signal, async () => {
      const result = await this.writeUnlocked(filePath, content, options, signal, true);
      return result;
    });
  }

  async move(
    fromPath: string,
    toPath: string,
    options?: MemoryStorageMoveOptions,
    signal?: AbortSignal
  ): Promise<MemoryStorageWriteResult> {
    const fromRel = assertValidRelativePath(fromPath);
    const toRel = assertValidRelativePath(toPath);
    if (fromRel === MEMORY_INDEX_FILE) {
      throw new MemoryRepoError('invalid_path', 'MEMORY.md cannot be moved');
    }
    if (fromRel === toRel) {
      throw new MemoryRepoError('invalid_path', 'Source and destination paths must differ');
    }
    return await withRepoLock(this.repoDir, signal, async () => {
      return await this.moveUnlocked(fromRel, toRel, options, signal, true);
    });
  }

  async delete(
    filePath: string,
    options?: MemoryStorageDeleteOptions,
    signal?: AbortSignal
  ): Promise<{ readonly deleted: boolean }> {
    const relPath = assertValidRelativePath(filePath);
    if (relPath === MEMORY_INDEX_FILE) {
      throw new MemoryRepoError('invalid_path', 'MEMORY.md cannot be deleted');
    }
    return await withRepoLock(this.repoDir, signal, async () => {
      return await this.deleteUnlocked(relPath, options, signal, true);
    });
  }

  async search(
    options: MemoryStorageSearchOptions,
    signal?: AbortSignal
  ): Promise<readonly MemoryStorageSearchHit[]> {
    throwIfAborted(signal);
    const normalizedPrefix = assertValidPrefix(options.prefix);
    const trimmedQuery = options.query.trim();
    if (!trimmedQuery) return [];
    const limit = Math.min(
      MAX_SEARCH_LIMIT,
      Math.max(1, Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT))
    );
    const normalizedQuery = trimmedQuery.toLowerCase();
    const tokens = [...new Set(normalizedQuery.split(/\s+/).filter((token) => token.length > 0))];
    const entries = await this.list(normalizedPrefix, signal);
    const hits: Array<MemoryStorageSearchHit & { readonly score: number }> = [];

    for (const entry of entries) {
      throwIfAborted(signal);
      if (entry.kind !== 'file' || entry.sizeBytes > MEMORY_FILE_MAX_BYTES) continue;
      let buffer: Buffer;
      try {
        const resolved = await this.resolveSafePath(entry.path, { allowMissing: true });
        if (!resolved.exists || !resolved.stat?.isFile()) continue;
        buffer = await readFileNoFollow(resolved.absPath);
      } catch (error) {
        if (error instanceof MemoryRepoError && error.code === 'invalid_path') continue;
        if (isFsCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP')) continue;
        throw new MemoryRepoError(
          'unavailable',
          `Failed to search memory file ${entry.path}: ${formatErrorMessage(error)}`
        );
      }
      if (buffer.byteLength > MEMORY_FILE_MAX_BYTES) continue;
      const content = buffer.toString('utf8');
      const lowerPath = entry.path.toLowerCase();
      const pathExact = lowerPath.includes(normalizedQuery);
      const pathTokenCount = tokens.filter((token) => lowerPath.includes(token)).length;
      const pathBonus = (pathExact ? 10 : 0) + pathTokenCount * 3;

      const lines = content.split(/\r?\n/);
      const matchedLines: Array<{
        readonly lineNumber: number;
        readonly lineText: string;
        readonly exact: boolean;
        readonly tokenCount: number;
      }> = [];
      let firstNonEmptyLine = '';

      for (let index = 0; index < lines.length; index += 1) {
        const rawLine = lines[index] ?? '';
        const trimmedLine = rawLine.trim();
        if (!firstNonEmptyLine && trimmedLine.length > 0) {
          firstNonEmptyLine = trimmedLine;
        }
        if (trimmedLine.length === 0) continue;
        const lowerLine = rawLine.toLowerCase();
        const exact = lowerLine.includes(normalizedQuery);
        let tokenCount = 0;
        for (const token of tokens) {
          if (lowerLine.includes(token)) tokenCount += 1;
        }
        if (exact || tokenCount > 0) {
          matchedLines.push({
            lineNumber: index + 1,
            lineText: rawLine,
            exact,
            tokenCount,
          });
        }
      }

      if (matchedLines.length > 0) {
        const countBonus = Math.min(matchedLines.length, MAX_LINE_COUNT_BONUS);
        for (const match of matchedLines) {
          const allTokens = match.tokenCount === tokens.length;
          const score =
            pathBonus +
            (match.exact ? 10 : 0) +
            match.tokenCount * 2 +
            (allTokens ? 4 : 0) +
            countBonus;
          const metadata = parseMemoryEntryMetadata(match.lineText);
          const links = extractMemoryWikiLinks(match.lineText);
          const snippet = match.lineText.trim().slice(0, MAX_SEARCH_SNIPPET_LENGTH);
          hits.push({
            path: entry.path,
            line: match.lineNumber,
            snippet,
            score,
            ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
            ...(links.length > 0 ? { links } : {}),
          });
        }
      } else if (pathBonus > 0) {
        hits.push({
          path: entry.path,
          snippet: (firstNonEmptyLine || entry.path).slice(0, MAX_SEARCH_SNIPPET_LENGTH),
          score: pathBonus,
        });
      }
    }

    hits.sort(
      (left, right) =>
        right.score - left.score ||
        compareCodeUnits(left.path, right.path) ||
        (left.line ?? 0) - (right.line ?? 0)
    );
    return hits.slice(0, limit);
  }

  async find(
    options?: {
      readonly prefix?: string;
      readonly name?: string;
      readonly tag?: string;
    },
    signal?: AbortSignal
  ): Promise<readonly MemoryStorageEntry[]> {
    throwIfAborted(signal);
    const normalizedPrefix = assertValidPrefix(options?.prefix);
    const entries = await this.list(normalizedPrefix, signal);
    const nameFilter = options?.name?.trim();
    const matchesName = nameFilter ? buildNameMatcher(nameFilter) : undefined;
    const tagFilter = options?.tag?.trim().toLowerCase();
    return entries.filter((entry) => {
      if (matchesName && !matchesName(entry.path)) return false;
      if (tagFilter && !entry.tags?.some((tag) => tag.toLowerCase() === tagFilter)) {
        return false;
      }
      return true;
    });
  }

  async transaction(
    ops: ReadonlyArray<
      | {
          readonly op: 'write';
          readonly path: string;
          readonly content: string;
          readonly options?: MemoryStorageWriteOptions;
        }
      | {
          readonly op: 'move';
          readonly fromPath: string;
          readonly toPath: string;
          readonly options?: MemoryStorageMoveOptions;
        }
      | {
          readonly op: 'delete';
          readonly path: string;
          readonly options?: MemoryStorageDeleteOptions;
        }
    >,
    signal?: AbortSignal
  ): Promise<void> {
    if (ops.length === 0) return;
    for (const op of ops) {
      if (op.op === 'write') {
        assertValidRelativePath(op.path);
      } else if (op.op === 'move') {
        const fromRel = assertValidRelativePath(op.fromPath);
        const toRel = assertValidRelativePath(op.toPath);
        if (fromRel === MEMORY_INDEX_FILE) {
          throw new MemoryRepoError('invalid_path', 'MEMORY.md cannot be moved');
        }
        if (fromRel === toRel) {
          throw new MemoryRepoError('invalid_path', 'Source and destination paths must differ');
        }
      } else if (op.op === 'delete') {
        const relPath = assertValidRelativePath(op.path);
        if (relPath === MEMORY_INDEX_FILE) {
          throw new MemoryRepoError('invalid_path', 'MEMORY.md cannot be deleted');
        }
      }
    }

    await withRepoLock(this.repoDir, signal, async () => {
      const touchedPaths = new Set<string>();
      for (const op of ops) {
        if (op.op === 'write') {
          const result = await this.writeUnlocked(op.path, op.content, op.options, signal, false);
          if (result.changed) touchedPaths.add(result.path);
        } else if (op.op === 'move') {
          const fromRel = assertValidRelativePath(op.fromPath);
          const toRel = assertValidRelativePath(op.toPath);
          await this.moveUnlocked(fromRel, toRel, op.options, signal, false);
          touchedPaths.add(fromRel);
          touchedPaths.add(toRel);
        } else if (op.op === 'delete') {
          const relPath = assertValidRelativePath(op.path);
          const result = await this.deleteUnlocked(relPath, op.options, signal, false);
          if (result.deleted) touchedPaths.add(relPath);
        }
      }
      if (touchedPaths.size > 0) {
        await this.commitPathsUnlocked(
          [...touchedPaths],
          `Update ${touchedPaths.size} memory file${touchedPaths.size === 1 ? '' : 's'}`,
          signal
        );
      }
    });
  }

  private async writeUnlocked(
    rawPath: string,
    content: string,
    options: MemoryStorageWriteOptions | undefined,
    signal: AbortSignal | undefined,
    autoCommit: boolean
  ): Promise<MemoryStorageWriteResult> {
    throwIfAborted(signal);
    const relPath = assertValidRelativePath(rawPath);
    const resolved = await this.resolveSafePath(relPath, {
      allowMissing: true,
      rejectNonDirParent: true,
    });
    if (resolved.exists && resolved.stat && !resolved.stat.isFile()) {
      throw new MemoryRepoError('invalid_path', `Memory path is a directory: ${relPath}`);
    }

    const revisions = await this.loadRevisionIndexUnlocked();
    let prevContent = '';
    let current: EffectiveRevision | undefined;
    if (resolved.exists && resolved.stat) {
      let prevBuffer: Buffer;
      try {
        prevBuffer = await readFileNoFollow(resolved.absPath);
      } catch (error) {
        if (isFsCode(error, 'ELOOP')) {
          throw new MemoryRepoError(
            'invalid_path',
            'Symbolic links are not permitted in Lody Memory'
          );
        }
        throw new MemoryRepoError(
          'unavailable',
          `Failed to read memory file ${relPath}: ${formatErrorMessage(error)}`
        );
      }
      prevContent = prevBuffer.toString('utf8');
      current = computeEffectiveRevision(
        revisions[relPath],
        sha256Hex(prevBuffer),
        resolved.stat.mtimeMs
      );
    }

    const mode = options?.mode ?? 'replace';
    if (mode === 'create' && resolved.exists) {
      throw new MemoryRepoError(
        'already_exists',
        `Memory file already exists: ${relPath}`,
        current?.revision
      );
    }

    const nextContent = mode === 'append' && resolved.exists ? prevContent + content : content;
    const nextBuffer = Buffer.from(nextContent, 'utf8');
    assertWithinMaxBytes(nextBuffer.byteLength, relPath);
    assertExpectedRevision(options?.expectedRevision, resolved.exists, current?.revision, relPath);

    const nextTags =
      options?.tags !== undefined
        ? options.tags.length > 0
          ? [...options.tags]
          : undefined
        : current?.tags;
    const nextDescription =
      options?.description !== undefined
        ? options.description.length > 0
          ? options.description
          : undefined
        : current?.description;

    if (
      resolved.exists &&
      current &&
      nextContent === prevContent &&
      areOptionalStringArraysEqual(current.tags, nextTags) &&
      current.description === nextDescription
    ) {
      return {
        path: relPath,
        sizeBytes: nextBuffer.byteLength,
        revision: current.revision,
        updatedAt: current.updatedAt,
        changed: false,
      };
    }

    await this.ensureGitDirUnlocked(signal);
    const verified = await this.resolveSafePath(relPath, {
      allowMissing: true,
      rejectNonDirParent: true,
    });
    await writeFileAtomic(verified.absPath, nextBuffer);

    const nextRevision = resolved.exists && current ? current.revision + 1 : 1;
    const updatedAt = this.now();
    revisions[relPath] = {
      revision: nextRevision,
      sha256: sha256Hex(nextBuffer),
      updatedAt,
      ...(nextTags ? { tags: nextTags } : {}),
      ...(nextDescription !== undefined ? { description: nextDescription } : {}),
    };
    await this.saveRevisionIndexUnlocked(revisions);
    if (autoCommit) {
      await this.commitPathsUnlocked(
        [relPath],
        `${resolved.exists ? 'Update' : 'Create'} ${relPath}`,
        signal
      );
    }
    return {
      path: relPath,
      sizeBytes: nextBuffer.byteLength,
      revision: nextRevision,
      updatedAt,
      changed: true,
    };
  }

  private async moveUnlocked(
    fromRel: string,
    toRel: string,
    options: MemoryStorageMoveOptions | undefined,
    signal: AbortSignal | undefined,
    autoCommit: boolean
  ): Promise<MemoryStorageWriteResult> {
    throwIfAborted(signal);
    const fromResolved = await this.resolveSafePath(fromRel, { allowMissing: false });
    if (!fromResolved.stat?.isFile()) {
      throw new MemoryRepoError('invalid_path', `Memory path is a directory: ${fromRel}`);
    }
    let buffer: Buffer;
    try {
      buffer = await readFileNoFollow(fromResolved.absPath);
    } catch (error) {
      if (isFsCode(error, 'ELOOP')) {
        throw new MemoryRepoError(
          'invalid_path',
          'Symbolic links are not permitted in Lody Memory'
        );
      }
      throw new MemoryRepoError(
        'unavailable',
        `Failed to read memory file ${fromRel}: ${formatErrorMessage(error)}`
      );
    }
    const sha256 = sha256Hex(buffer);
    const revisions = await this.loadRevisionIndexUnlocked();
    const current = computeEffectiveRevision(revisions[fromRel], sha256, fromResolved.stat.mtimeMs);
    assertExpectedRevision(options?.expectedRevision, true, current.revision, fromRel);

    const toResolved = await this.resolveSafePath(toRel, {
      allowMissing: true,
      rejectNonDirParent: true,
    });
    if (toResolved.exists) {
      if (!toResolved.stat?.isFile()) {
        throw new MemoryRepoError('invalid_path', `Destination path is a directory: ${toRel}`);
      }
      if (!options?.overwrite) {
        throw new MemoryRepoError('already_exists', `Destination file already exists: ${toRel}`);
      }
    }

    await fs.mkdir(path.dirname(toResolved.absPath), { recursive: true });
    await fs.rename(fromResolved.absPath, toResolved.absPath);
    await this.ensureGitDirUnlocked(signal);

    const nextRevision = current.revision + 1;
    const updatedAt = this.now();
    delete revisions[fromRel];
    revisions[toRel] = {
      revision: nextRevision,
      sha256,
      updatedAt,
      ...(current.tags ? { tags: current.tags } : {}),
      ...(current.description !== undefined ? { description: current.description } : {}),
    };
    await this.saveRevisionIndexUnlocked(revisions);
    if (autoCommit) {
      await this.commitPathsUnlocked([fromRel, toRel], `Move ${fromRel} to ${toRel}`, signal);
    }
    return {
      path: toRel,
      sizeBytes: buffer.byteLength,
      revision: nextRevision,
      updatedAt,
      changed: true,
    };
  }

  private async deleteUnlocked(
    relPath: string,
    options: MemoryStorageDeleteOptions | undefined,
    signal: AbortSignal | undefined,
    autoCommit: boolean
  ): Promise<{ readonly deleted: boolean }> {
    throwIfAborted(signal);
    const expectedRevision = options?.expectedRevision;
    if (
      expectedRevision !== undefined &&
      expectedRevision !== -1 &&
      (!Number.isInteger(expectedRevision) || expectedRevision < 1)
    ) {
      throw new MemoryRepoError(
        'conflict',
        `Delete expectedRevision must be a positive integer (got ${expectedRevision})`
      );
    }
    const resolved = await this.resolveSafePath(relPath, { allowMissing: true });
    if (!resolved.exists || !resolved.stat) {
      if (expectedRevision !== undefined && expectedRevision > 0) {
        throw new MemoryRepoError('conflict', `Memory file not found: ${relPath}`, 0);
      }
      return { deleted: false };
    }
    if (!resolved.stat.isFile()) {
      throw new MemoryRepoError('invalid_path', `Memory path is a directory: ${relPath}`);
    }

    const revisions = await this.loadRevisionIndexUnlocked();
    if (expectedRevision !== undefined && expectedRevision !== -1) {
      const buffer = await readFileNoFollow(resolved.absPath);
      const current = computeEffectiveRevision(
        revisions[relPath],
        sha256Hex(buffer),
        resolved.stat.mtimeMs
      );
      assertExpectedRevision(expectedRevision, true, current.revision, relPath);
    }

    await fs.unlink(resolved.absPath);
    await this.ensureGitDirUnlocked(signal);
    if (Object.prototype.hasOwnProperty.call(revisions, relPath)) {
      delete revisions[relPath];
      await this.saveRevisionIndexUnlocked(revisions);
    }
    if (autoCommit) {
      await this.commitPathsUnlocked([relPath], `Delete ${relPath}`, signal);
    }
    return { deleted: true };
  }

  private async resolveSafePath(
    relPath: string,
    options?: { readonly allowMissing?: boolean; readonly rejectNonDirParent?: boolean }
  ): Promise<ResolvedSafePath> {
    const normalizedRel = assertValidRelativePath(relPath);
    const segments = normalizedRel.split('/');
    const absPath = path.resolve(this.repoDir, ...segments);
    if (absPath === this.repoDir || !absPath.startsWith(this.repoDir + path.sep)) {
      throw new MemoryRepoError('invalid_path', 'Memory path escapes repository root');
    }

    let rootStat: Stats;
    try {
      rootStat = await fs.lstat(this.repoDir);
    } catch (error) {
      if (isFsCode(error, 'ENOENT', 'ENOTDIR')) {
        if (options?.allowMissing) {
          return { relPath: normalizedRel, absPath, exists: false, stat: null };
        }
        throw new MemoryRepoError('not_found', `Memory file not found: ${normalizedRel}`);
      }
      throw new MemoryRepoError(
        'unavailable',
        `Failed to inspect memory repository: ${formatErrorMessage(error)}`
      );
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new MemoryRepoError('invalid_path', 'Memory repository root must be a real directory');
    }

    const realRoot = await fs.realpath(this.repoDir);
    let current = this.repoDir;
    let deepestExisting = this.repoDir;
    let targetStat: Stats | null = null;

    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      if (!segment) {
        throw new MemoryRepoError('invalid_path', 'Memory path must not contain empty segments');
      }
      current = path.join(current, segment);
      let entryStat: Stats;
      try {
        entryStat = await fs.lstat(current);
      } catch (error) {
        if (isFsCode(error, 'ENOENT')) {
          if (options?.allowMissing) break;
          throw new MemoryRepoError('not_found', `Memory file not found: ${normalizedRel}`);
        }
        if (isFsCode(error, 'ENOTDIR')) {
          if (options?.rejectNonDirParent) {
            throw new MemoryRepoError(
              'invalid_path',
              `Parent path is not a directory: ${normalizedRel}`
            );
          }
          if (options?.allowMissing) {
            return { relPath: normalizedRel, absPath, exists: false, stat: null };
          }
          throw new MemoryRepoError('not_found', `Memory file not found: ${normalizedRel}`);
        }
        throw new MemoryRepoError(
          'unavailable',
          `Failed to inspect memory path: ${formatErrorMessage(error)}`
        );
      }
      if (entryStat.isSymbolicLink()) {
        throw new MemoryRepoError(
          'invalid_path',
          'Symbolic links are not permitted in Lody Memory'
        );
      }
      const isLast = index === segments.length - 1;
      if (!isLast && !entryStat.isDirectory()) {
        if (options?.rejectNonDirParent) {
          throw new MemoryRepoError(
            'invalid_path',
            `Parent path is not a directory: ${normalizedRel}`
          );
        }
        if (options?.allowMissing) {
          return { relPath: normalizedRel, absPath, exists: false, stat: null };
        }
        throw new MemoryRepoError('not_found', `Memory file not found: ${normalizedRel}`);
      }
      deepestExisting = current;
      if (isLast) {
        targetStat = entryStat;
      }
    }

    const realAncestor = await fs.realpath(deepestExisting);
    if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + path.sep)) {
      throw new MemoryRepoError('invalid_path', 'Memory path escapes repository root');
    }
    if (!targetStat && !options?.allowMissing) {
      throw new MemoryRepoError('not_found', `Memory file not found: ${normalizedRel}`);
    }
    return {
      relPath: normalizedRel,
      absPath,
      exists: targetStat !== null,
      stat: targetStat,
    };
  }

  private getRevisionIndexPath(): string {
    return path.join(this.repoDir, '.git', REVISIONS_FILE_NAME);
  }

  private async loadRevisionIndexUnlocked(): Promise<RevisionIndex> {
    try {
      const raw = await fs.readFile(this.getRevisionIndexPath(), 'utf8');
      const parsed = RevisionIndexSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        this.logger?.debug('[memory] ignoring invalid revision index file');
        return {};
      }
      return { ...parsed.data };
    } catch (error) {
      if (isFsCode(error, 'ENOENT', 'ENOTDIR')) return {};
      this.logger?.debug(`[memory] failed to read revision index: ${formatErrorMessage(error)}`);
      return {};
    }
  }

  private async saveRevisionIndexUnlocked(index: RevisionIndex): Promise<void> {
    const payload = Buffer.from(JSON.stringify(index), 'utf8');
    await writeFileAtomic(this.getRevisionIndexPath(), payload);
  }

  private async execGit(
    args: readonly string[],
    signal?: AbortSignal
  ): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
    return await this.runGit({ cwd: this.repoDir, args, signal });
  }

  private async ensureGitDirUnlocked(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await fs.mkdir(this.repoDir, { recursive: true });
    const rootStat = await fs.lstat(this.repoDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new MemoryRepoError('invalid_path', 'Memory repository root must be a real directory');
    }
    const gitDir = path.join(this.repoDir, '.git');
    try {
      const gitStat = await fs.lstat(gitDir);
      if (gitStat.isSymbolicLink() || !gitStat.isDirectory()) {
        throw new MemoryRepoError(
          'invalid_path',
          'Memory repository .git must be a real directory'
        );
      }
      return;
    } catch (error) {
      if (!isFsCode(error, 'ENOENT')) {
        if (error instanceof MemoryRepoError) throw error;
        throw new MemoryRepoError(
          'unavailable',
          `Failed to inspect memory repository .git directory: ${formatErrorMessage(error)}`
        );
      }
    }
    const initResult = await this.execGit(['init'], signal);
    if (initResult.code !== 0) {
      throw new MemoryRepoError(
        'unavailable',
        initResult.stderr.trim() || 'Failed to initialize Lody Memory Git repository'
      );
    }
  }

  private async hasGitDirUnlocked(): Promise<boolean> {
    let rootStat: Stats;
    try {
      rootStat = await fs.lstat(this.repoDir);
    } catch (error) {
      if (isFsCode(error, 'ENOENT', 'ENOTDIR')) return false;
      throw new MemoryRepoError(
        'unavailable',
        `Failed to inspect memory repository: ${formatErrorMessage(error)}`
      );
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new MemoryRepoError('invalid_path', 'Memory repository root must be a real directory');
    }
    try {
      const gitStat = await fs.lstat(path.join(this.repoDir, '.git'));
      if (gitStat.isSymbolicLink() || !gitStat.isDirectory()) {
        throw new MemoryRepoError(
          'invalid_path',
          'Memory repository .git must be a real directory'
        );
      }
      return true;
    } catch (error) {
      if (isFsCode(error, 'ENOENT', 'ENOTDIR')) return false;
      if (error instanceof MemoryRepoError) throw error;
      throw new MemoryRepoError(
        'unavailable',
        `Failed to inspect memory repository .git directory: ${formatErrorMessage(error)}`
      );
    }
  }

  private async assertBlobWithinMaxBytesUnlocked(
    objectHash: string,
    relPath: string,
    signal?: AbortSignal
  ): Promise<void> {
    const sizeResult = await this.execGit(['cat-file', '-s', objectHash], signal);
    if (sizeResult.code !== 0) {
      throw new MemoryRepoError(
        'unavailable',
        sizeResult.stderr.trim() || `Failed to inspect blob for ${relPath}`
      );
    }
    const trimmed = sizeResult.stdout.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new MemoryRepoError('unavailable', `Invalid blob size for ${relPath}`);
    }
    assertWithinMaxBytes(Number(trimmed), relPath);
  }

  private async readBlobContentUnlocked(
    objectHash: string,
    relPath: string,
    signal?: AbortSignal
  ): Promise<string> {
    const contentResult = await this.execGit(['cat-file', '-p', objectHash], signal);
    if (contentResult.code !== 0) {
      throw new MemoryRepoError(
        'unavailable',
        contentResult.stderr.trim() || `Failed to read blob for ${relPath}`
      );
    }
    return contentResult.stdout;
  }

  private async hasHeadCommitUnlocked(signal?: AbortSignal): Promise<boolean> {
    const result = await this.execGit(['rev-parse', '--verify', '--quiet', 'HEAD'], signal);
    return result.code === 0;
  }

  private async commitPathsUnlocked(
    relPaths: readonly string[],
    message: string,
    signal?: AbortSignal
  ): Promise<void> {
    await this.ensureGitDirUnlocked(signal);
    const uniquePaths = [...new Set(relPaths)].sort(compareCodeUnits);
    if (uniquePaths.length === 0) return;

    for (const relPath of uniquePaths) {
      const absPath = path.join(this.repoDir, ...relPath.split('/'));
      let existsOnDisk = true;
      try {
        await fs.lstat(absPath);
      } catch (error) {
        if (isFsCode(error, 'ENOENT', 'ENOTDIR')) {
          existsOnDisk = false;
        } else {
          throw new MemoryRepoError(
            'unavailable',
            `Failed to inspect ${relPath} before staging: ${formatErrorMessage(error)}`
          );
        }
      }
      const stageArgs = existsOnDisk
        ? ['add', '-f', '--', relPath]
        : ['rm', '--cached', '--ignore-unmatch', '-f', '--', relPath];
      const stageResult = await this.execGit(stageArgs, signal);
      if (stageResult.code !== 0) {
        throw new MemoryRepoError(
          'unavailable',
          stageResult.stderr.trim() || `Failed to stage ${relPath}`
        );
      }
    }

    const diffResult = await this.execGit(
      ['diff', '--cached', '--name-only', '--no-renames', '-z', '--', ...uniquePaths],
      signal
    );
    if (diffResult.code !== 0) {
      throw new MemoryRepoError(
        'unavailable',
        diffResult.stderr.trim() || 'Failed to inspect staged memory changes'
      );
    }
    const stagedPaths = diffResult.stdout.split('\0').filter((entry) => entry.length > 0);
    if (stagedPaths.length === 0) return;

    const commitResult = await this.execGit(
      ['commit', '--no-verify', '-m', message, '--only', '--', ...stagedPaths],
      signal
    );
    if (commitResult.code !== 0) {
      if (isNothingToCommitOutput(commitResult.stdout, commitResult.stderr)) {
        return;
      }
      throw new MemoryRepoError(
        'unavailable',
        commitResult.stderr.trim() || commitResult.stdout.trim() || 'Git commit failed'
      );
    }
  }
}
