import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LoroRepo } from 'loro-repo';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CloudMemoryHttpError,
  createCloudFsControlHttpClient,
  createCloudFsMemoryStoragePort,
  type MemoryStorageEntry,
  type MemoryStorageReadResult,
  type MemoryStorageSearchHit,
  type MemoryStorageStat,
  type MemoryStorageStatus,
} from '@lody/cloud-api';
import type { CloudMemoryRepoBackend, CloudMemoryStoragePort } from '@lody/platform';
import {
  LODY_MEMORY_PROVIDER_ID,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_INDEX_FILE,
  MEMORY_SOUL_FILE,
  MachineMemoryRepoResponseSchema,
  createMemoryRepoDoc,
  getWorkspaceFlockDocId,
  writeMemoryRepoToFlock,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import { runCommandTextLegacy } from '@lody/shared/node/process';
import { toShared } from '@/platform/process-options';
import { createLogger } from '@/utils/logger';
import {
  LocalFsMemoryBackend,
  MemoryRepoError,
  MemoryRepoService,
  getMemoriesRootDir,
  getMemoryRepoDir,
} from './index';

const WORKSPACE_ID = 'ws-memory-test' as WorkspaceId;
const MACHINE_ID = 'machine-local-1' as MachineId;
const OTHER_MACHINE_ID = 'machine-remote-2' as MachineId;
const OWNER_USER_ID = 'user-owner';
const MEMBER_USER_ID = 'user-member';

const silentLogger = createLogger({ level: 'silent', transports: 'console' });
const tempDirs: string[] = [];

async function makeTempDir(prefix = 'lody-memory-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeClock(start = 1_700_000_000_000): () => number {
  let current = start;
  return () => {
    current += 1000;
    return current;
  };
}

async function runGitInspect(cwd: string, args: readonly string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  const result = await runCommandTextLegacy(
    {
      command: 'git',
      args: ['-c', 'commit.gpgsign=false', ...args],
      cwd,
      env,
      check: 'exit-0',
      timeout: 15_000,
    },
    toShared()
  );
  return result.stdout.trim();
}

async function runGitWrite(cwd: string, args: readonly string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@lody.local',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@lody.local',
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  const result = await runCommandTextLegacy(
    {
      command: 'git',
      args: ['-c', 'commit.gpgsign=false', ...args],
      cwd,
      env,
      check: 'exit-0',
      timeout: 15_000,
    },
    toShared()
  );
  return result.stdout.trim();
}

interface StoredCloudFile {
  content: string;
  revision: number;
  updatedAt: number;
  tags?: string[];
  description?: string;
}

function createFakeCloudMemoryPort(options?: {
  status?: MemoryStorageStatus;
  omitDeleteRepo?: boolean;
  onReadError?: (memoryId: string, filePath: string) => unknown;
  onWriteError?: (memoryId: string, filePath: string) => unknown;
}): {
  readonly port: CloudMemoryStoragePort;
  readonly filesByRepo: Map<string, Map<string, StoredCloudFile>>;
  provisionCalls: number;
} {
  const filesByRepo = new Map<string, Map<string, StoredCloudFile>>();
  const state = {
    provisionCalls: 0,
    status: options?.status ?? { available: true, provisioned: false },
  };
  let clock = 2_000_000_000_000;
  const nextTime = () => {
    clock += 1000;
    return clock;
  };
  const repoKey = (
    workspaceId: string,
    scope: 'private' | 'shared',
    ownerUserId: string,
    memoryId: string
  ) => `${workspaceId}:${scope}:${ownerUserId}:${memoryId}`;
  const bucket = (
    workspaceId: string,
    scope: 'private' | 'shared',
    ownerUserId: string,
    memoryId: string
  ): Map<string, StoredCloudFile> => {
    const key = repoKey(workspaceId, scope, ownerUserId, memoryId);
    let map = filesByRepo.get(key);
    if (!map) {
      map = new Map();
      filesByRepo.set(key, map);
    }
    return map;
  };
  const sha = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');

  const openRepo = ({
    workspaceId,
    memoryId,
    ownerUserId,
    scope,
  }: {
    readonly workspaceId: WorkspaceId;
    readonly memoryId: string;
    readonly ownerUserId: string;
    readonly scope: 'private' | 'shared';
  }): CloudMemoryRepoBackend => {
    const repoFiles = bucket(workspaceId, scope, ownerUserId, memoryId);
    return {
      async stat(filePath): Promise<MemoryStorageStat | null> {
        const entry = repoFiles.get(filePath);
        if (!entry) return null;
        return {
          path: filePath,
          kind: 'file',
          sizeBytes: Buffer.byteLength(entry.content, 'utf8'),
          revision: entry.revision,
          updatedAt: entry.updatedAt,
          sha256: sha(entry.content),
          ...(entry.tags ? { tags: [...entry.tags] } : {}),
          ...(entry.description !== undefined ? { description: entry.description } : {}),
        };
      },
      async list(prefix): Promise<readonly MemoryStorageEntry[]> {
        const out: MemoryStorageEntry[] = [];
        for (const [filePath, entry] of repoFiles.entries()) {
          if (prefix && !filePath.startsWith(`${prefix}/`)) continue;
          out.push({
            path: filePath,
            kind: 'file',
            sizeBytes: Buffer.byteLength(entry.content, 'utf8'),
            revision: entry.revision,
            updatedAt: entry.updatedAt,
            ...(entry.tags ? { tags: [...entry.tags] } : {}),
            ...(entry.description !== undefined ? { description: entry.description } : {}),
          });
        }
        return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      },
      async read(filePath): Promise<MemoryStorageReadResult> {
        const injected = options?.onReadError?.(memoryId, filePath);
        if (injected !== undefined) throw injected;
        const entry = repoFiles.get(filePath);
        if (!entry) throw Object.assign(new Error('Not found'), { status: 404 });
        return {
          path: filePath,
          content: entry.content,
          sizeBytes: Buffer.byteLength(entry.content, 'utf8'),
          revision: entry.revision,
          updatedAt: entry.updatedAt,
          sha256: sha(entry.content),
          ...(entry.tags ? { tags: [...entry.tags] } : {}),
          ...(entry.description !== undefined ? { description: entry.description } : {}),
        };
      },
      async write(filePath, content, writeOptions) {
        const injected = options?.onWriteError?.(memoryId, filePath);
        if (injected !== undefined) throw injected;
        const existing = repoFiles.get(filePath);
        if (writeOptions?.mode === 'create' && existing) {
          throw Object.assign(new Error('Exists'), { code: 'already_exists' });
        }
        const expected = writeOptions?.expectedRevision;
        if (expected === 0 && existing) {
          throw Object.assign(new Error('Conflict'), {
            name: 'ConflictError',
            revision: existing.revision,
          });
        }
        if (expected !== undefined && expected > 0 && existing?.revision !== expected) {
          throw Object.assign(new Error('Conflict'), {
            status: 409,
            currentRevision: existing?.revision ?? 0,
          });
        }
        const nextContent =
          writeOptions?.mode === 'append' && existing ? existing.content + content : content;
        const revision = existing ? existing.revision + 1 : 1;
        const updatedAt = nextTime();
        repoFiles.set(filePath, {
          content: nextContent,
          revision,
          updatedAt,
          ...(writeOptions?.tags ? { tags: [...writeOptions.tags] } : {}),
          ...(writeOptions?.description !== undefined
            ? { description: writeOptions.description }
            : {}),
        });
        return {
          path: filePath,
          sizeBytes: Buffer.byteLength(nextContent, 'utf8'),
          revision,
          updatedAt,
          changed: true,
        };
      },
      async move(fromPath, toPath, moveOptions) {
        const existing = repoFiles.get(fromPath);
        if (!existing) throw Object.assign(new Error('Not found'), { status: 404 });
        if (repoFiles.has(toPath) && !moveOptions?.overwrite) {
          throw Object.assign(new Error('Exists'), { code: 'already_exists' });
        }
        const revision = existing.revision + 1;
        const updatedAt = nextTime();
        repoFiles.delete(fromPath);
        repoFiles.set(toPath, { ...existing, revision, updatedAt });
        return {
          path: toPath,
          sizeBytes: Buffer.byteLength(existing.content, 'utf8'),
          revision,
          updatedAt,
          changed: true,
        };
      },
      async delete(filePath) {
        return { deleted: repoFiles.delete(filePath) };
      },
      async search(searchOptions): Promise<readonly MemoryStorageSearchHit[]> {
        const needle = searchOptions.query.trim().toLowerCase();
        if (!needle) return [];
        const hits: MemoryStorageSearchHit[] = [];
        for (const [filePath, entry] of repoFiles.entries()) {
          if (searchOptions.prefix && !filePath.startsWith(`${searchOptions.prefix}/`)) continue;
          const lines = entry.content.split('\n');
          lines.forEach((line, index) => {
            if (line.toLowerCase().includes(needle)) {
              hits.push({ path: filePath, line: index + 1, snippet: line.trim(), score: 15 });
            }
          });
        }
        return hits.slice(0, searchOptions.limit ?? 20);
      },
      async find(findOptions) {
        const entries = await this.list(findOptions?.prefix);
        const needle = findOptions?.name?.toLowerCase();
        return needle
          ? entries.filter((entry) => entry.path.toLowerCase().includes(needle))
          : entries;
      },
    };
  };

  return {
    port: {
      async getStatus() {
        return { ...state.status };
      },
      async ensureProvisioned() {
        state.provisionCalls += 1;
        if (state.status.available) {
          state.status = { available: true, provisioned: true };
        }
        return { ...state.status };
      },
      ...(options?.omitDeleteRepo
        ? {}
        : {
            async deleteRepo(ref) {
              filesByRepo.delete(
                repoKey(ref.workspaceId, ref.scope, ref.ownerUserId, ref.memoryId)
              );
            },
          }),
      async moveRepoScope(input) {
        if (input.fromScope === input.toScope) return;
        const fromKey = repoKey(
          input.workspaceId,
          input.fromScope,
          input.ownerUserId,
          input.memoryId
        );
        const toKey = repoKey(input.workspaceId, input.toScope, input.ownerUserId, input.memoryId);
        const existing = filesByRepo.get(fromKey);
        if (existing) {
          filesByRepo.set(toKey, existing);
          filesByRepo.delete(fromKey);
        }
      },
      openRepo,
    },
    filesByRepo,
    get provisionCalls() {
      return state.provisionCalls;
    },
  };
}

async function expectMemoryErrorCode(
  promise: Promise<unknown>,
  code: string
): Promise<MemoryRepoError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MemoryRepoError);
    expect((error as MemoryRepoError).code).toBe(code);
    return error as MemoryRepoError;
  }
  throw new Error(`Expected MemoryRepoError(${code}) to be thrown`);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('LocalFsMemoryBackend', () => {
  it('resolves repo directories under memories/ and rejects invalid IDs', async () => {
    const dataDir = await makeTempDir();
    expect(getMemoriesRootDir(dataDir)).toBe(path.join(dataDir, 'memories'));
    expect(getMemoryRepoDir('team-notes.v1', dataDir)).toBe(
      path.join(dataDir, 'memories', 'team-notes.v1')
    );
    expect(() => getMemoryRepoDir('../escape', dataDir)).toThrow(MemoryRepoError);
    expect(() => getMemoryRepoDir('UpperCase', dataDir)).toThrow(MemoryRepoError);
  });

  it('initializes git with isolated author identity, commits changes, and skips identical writes', async () => {
    const dataDir = await makeTempDir();
    const repoDir = getMemoryRepoDir('alpha', dataDir);
    const backend = new LocalFsMemoryBackend({ repoDir, now: makeClock() });

    await backend.ensureInitialized({
      soul: '# Alpha\n',
      index: '# Memory\n\n- [[notes/arch]]\n',
      files: { 'notes/arch.md': 'Initial note\n' },
    });

    const gitStat = await fs.lstat(path.join(repoDir, '.git'));
    expect(gitStat.isDirectory()).toBe(true);
    const revFileStat = await fs.lstat(path.join(repoDir, '.git', 'lody-memory-revisions.json'));
    expect(revFileStat.isFile()).toBe(true);

    const initialFiles = (await runGitInspect(repoDir, ['ls-files'])).split('\n').sort();
    expect(initialFiles).toEqual(['MEMORY.md', 'SOUL.md', 'notes/arch.md']);

    await backend.ensureInitialized({
      soul: 'OVERWRITE ATTEMPT',
      files: { 'notes/extra.md': 'Added later\n' },
    });
    expect((await backend.read(MEMORY_SOUL_FILE)).content).toBe('# Alpha\n');
    expect((await backend.read('notes/extra.md')).content).toBe('Added later\n');

    const countBeforeWrite = Number(await runGitInspect(repoDir, ['rev-list', '--count', 'HEAD']));
    const created = await backend.write('notes/log.md', 'line 1\n', {
      tags: ['daily'],
      description: 'Daily notes',
    });
    expect(created.changed).toBe(true);
    expect(created.revision).toBe(1);

    const author = await runGitInspect(repoDir, ['log', '-1', '--format=%an <%ae>']);
    expect(author).toBe('Lody Memory <memory@lody.local>');

    const countAfterWrite = Number(await runGitInspect(repoDir, ['rev-list', '--count', 'HEAD']));
    expect(countAfterWrite).toBe(countBeforeWrite + 1);

    const noop = await backend.write('notes/log.md', 'line 1\n');
    expect(noop.changed).toBe(false);
    expect(noop.revision).toBe(1);
    const countAfterNoop = Number(await runGitInspect(repoDir, ['rev-list', '--count', 'HEAD']));
    expect(countAfterNoop).toBe(countAfterWrite);

    const appended = await backend.write('notes/log.md', 'line 2\n', { mode: 'append' });
    expect(appended.changed).toBe(true);
    expect(appended.revision).toBe(2);
    const readBack = await backend.read('notes/log.md');
    expect(readBack.content).toBe('line 1\nline 2\n');
    expect(readBack.tags).toEqual(['daily']);
    expect(readBack.description).toBe('Daily notes');

    await expectMemoryErrorCode(
      backend.write('notes/log.md', 'dup', { mode: 'create' }),
      'already_exists'
    );
    await expectMemoryErrorCode(
      backend.write('notes/huge.md', 'x'.repeat(MEMORY_FILE_MAX_BYTES + 1)),
      'payload_too_large'
    );
  });

  it('commits only Lody-touched paths without blocking on or sweeping unrelated dirty files', async () => {
    const dataDir = await makeTempDir();
    const repoDir = getMemoryRepoDir('dirty', dataDir);
    const backend = new LocalFsMemoryBackend({ repoDir, now: makeClock() });
    await backend.ensureInitialized({ index: '# Memory\n' });

    await fs.writeFile(path.join(repoDir, 'untracked-manual.md'), 'do not commit me\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'MEMORY.md'), '# Manual local edit\n', 'utf8');

    const result = await backend.write('lody-note.md', 'managed content\n');
    expect(result.changed).toBe(true);

    const committedInLatest = (
      await runGitInspect(repoDir, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'])
    ).split('\n');
    expect(committedInLatest).toEqual(['lody-note.md']);

    const status = await runGitInspect(repoDir, ['status', '--short']);
    expect(status).toContain('M MEMORY.md');
    expect(status).toContain('?? untracked-manual.md');
  });

  it('serializes concurrent writes across two backend instances targeting the same repo', async () => {
    const dataDir = await makeTempDir();
    const repoDir = getMemoryRepoDir('concurrent', dataDir);
    const clock = makeClock();
    const first = new LocalFsMemoryBackend({ repoDir, now: clock });
    const second = new LocalFsMemoryBackend({ repoDir, now: clock });
    await first.ensureInitialized({ index: '# Memory\n' });

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) => {
        const instance = index % 2 === 0 ? first : second;
        return instance.write('counter.md', `entry-${index}\n`, { mode: 'append' });
      })
    );

    expect(results.map((entry) => entry.revision).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    const finalFile = await first.read('counter.md');
    expect(finalFile.revision).toBe(8);
    expect(finalFile.content.trim().split('\n')).toHaveLength(8);
  });

  it('rejects invalid paths, .git segments, and symlinks, and skips symlinks in list and search', async () => {
    const dataDir = await makeTempDir();
    const outsideDir = await makeTempDir('lody-memory-outside-');
    const outsideFile = path.join(outsideDir, 'secret.md');
    await fs.writeFile(outsideFile, 'TOP_SECRET_TOKEN\n', 'utf8');

    const repoDir = getMemoryRepoDir('safe', dataDir);
    const backend = new LocalFsMemoryBackend({ repoDir, now: makeClock() });
    await backend.ensureInitialized({
      soul: '# Safe\n',
      index: '# Memory\n',
      files: { 'notes/visible.md': 'ordinary text\n' },
    });

    await fs.symlink(outsideFile, path.join(repoDir, 'link-file.md'));
    await fs.symlink(outsideDir, path.join(repoDir, 'link-dir'));

    const invalidPaths = [
      '../escape.md',
      'notes/../../escape.md',
      '.git/config',
      '.GIT/HEAD',
      'notes/.Git/index',
      'a\\b.md',
      '/leading.md',
      'link-file.md',
      'link-dir/secret.md',
      'link-dir/new.md',
    ];

    for (const badPath of invalidPaths) {
      await expectMemoryErrorCode(backend.read(badPath), 'invalid_path');
      await expectMemoryErrorCode(backend.write(badPath, 'x'), 'invalid_path');
      await expectMemoryErrorCode(backend.move(badPath, 'dest.md'), 'invalid_path');
      await expectMemoryErrorCode(backend.move('notes/visible.md', badPath), 'invalid_path');
      await expectMemoryErrorCode(backend.delete(badPath), 'invalid_path');
    }

    await expectMemoryErrorCode(backend.stat('link-file.md'), 'invalid_path');
    await expectMemoryErrorCode(backend.list('link-dir'), 'invalid_path');
    expect(await backend.stat('notes/missing.md')).toBeNull();
    expect(await backend.stat('notes/visible.md/child.md')).toBeNull();

    const listed = await backend.list();
    expect(listed.map((entry) => entry.path)).toEqual([
      'MEMORY.md',
      'SOUL.md',
      'notes',
      'notes/visible.md',
    ]);

    const hits = await backend.search({ query: 'TOP_SECRET_TOKEN' });
    expect(hits).toEqual([]);
    expect(await fs.readFile(outsideFile, 'utf8')).toBe('TOP_SECRET_TOKEN\n');
  });

  it('enforces expectedRevision CAS and detects external disk edits', async () => {
    const dataDir = await makeTempDir();
    const repoDir = getMemoryRepoDir('cas', dataDir);
    const backend = new LocalFsMemoryBackend({ repoDir, now: makeClock() });

    const created = await backend.write('doc.md', 'v1', { expectedRevision: 0 });
    expect(created.revision).toBe(1);

    const existsConflict = await expectMemoryErrorCode(
      backend.write('doc.md', 'v2', { expectedRevision: 0 }),
      'conflict'
    );
    expect(existsConflict.currentRevision).toBe(1);

    const wrongRev = await expectMemoryErrorCode(
      backend.write('doc.md', 'v2', { expectedRevision: 9 }),
      'conflict'
    );
    expect(wrongRev.currentRevision).toBe(1);

    const updated = await backend.write('doc.md', 'v2', { expectedRevision: 1 });
    expect(updated.revision).toBe(2);

    await fs.writeFile(path.join(repoDir, 'doc.md'), 'external edit', 'utf8');
    const afterExternal = await backend.read('doc.md');
    expect(afterExternal.revision).toBe(3);

    const staleConflict = await expectMemoryErrorCode(
      backend.write('doc.md', 'v3', { expectedRevision: 2 }),
      'conflict'
    );
    expect(staleConflict.currentRevision).toBe(3);

    const resolved = await backend.write('doc.md', 'v3', { expectedRevision: 3 });
    expect(resolved.revision).toBe(4);
  });

  it('moves, deletes, commits, and protects MEMORY.md from move and delete', async () => {
    const dataDir = await makeTempDir();
    const repoDir = getMemoryRepoDir('ops', dataDir);
    const backend = new LocalFsMemoryBackend({ repoDir, now: makeClock() });
    await backend.ensureInitialized({
      index: '# Memory\n',
      files: { 'draft.md': 'hello\n', 'keep.md': 'stay\n' },
    });

    await expectMemoryErrorCode(backend.move(MEMORY_INDEX_FILE, 'other.md'), 'invalid_path');
    await expectMemoryErrorCode(backend.delete(MEMORY_INDEX_FILE), 'invalid_path');
    await expectMemoryErrorCode(backend.move('draft.md', 'draft.md'), 'invalid_path');
    await expectMemoryErrorCode(backend.move('draft.md', 'keep.md'), 'already_exists');

    const moved = await backend.move('draft.md', 'archive/final.md', { expectedRevision: 1 });
    expect(moved.path).toBe('archive/final.md');
    expect(moved.revision).toBe(2);
    expect(await backend.stat('draft.md')).toBeNull();
    expect((await backend.read('archive/final.md')).content).toBe('hello\n');

    const trackedAfterMove = (await runGitInspect(repoDir, ['ls-files'])).split('\n').sort();
    expect(trackedAfterMove).toEqual(['MEMORY.md', 'archive/final.md', 'keep.md']);

    await expectMemoryErrorCode(
      backend.delete('archive/final.md', { expectedRevision: 1 }),
      'conflict'
    );
    expect(await backend.delete('archive/final.md', { expectedRevision: 2 })).toEqual({
      deleted: true,
    });
    expect(await backend.delete('archive/final.md')).toEqual({ deleted: false });
    await expectMemoryErrorCode(
      backend.delete('archive/final.md', { expectedRevision: 1 }),
      'conflict'
    );

    const trackedAfterDelete = (await runGitInspect(repoDir, ['ls-files'])).split('\n').sort();
    expect(trackedAfterDelete).toEqual(['MEMORY.md', 'keep.md']);

    await backend.transaction([
      { op: 'write', path: 'batch-a.md', content: 'a', options: { tags: ['batch'] } },
      { op: 'write', path: 'batch-b.md', content: 'b' },
      { op: 'delete', path: 'keep.md' },
    ]);
    const latestFiles = (
      await runGitInspect(repoDir, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'])
    )
      .split('\n')
      .sort();
    expect(latestFiles).toEqual(['batch-a.md', 'batch-b.md', 'keep.md']);
    expect((await backend.find({ name: 'batch-*.md', tag: 'batch' })).map((e) => e.path)).toEqual([
      'batch-a.md',
    ]);

    await fs.writeFile(path.join(repoDir, 'untracked-src.md'), 'raw', 'utf8');
    const movedUntracked = await backend.move('untracked-src.md', 'tracked-dest.md');
    expect(movedUntracked.revision).toBe(2);
    expect((await backend.read('tracked-dest.md')).content).toBe('raw');

    await fs.writeFile(path.join(repoDir, 'untracked-del.md'), 'temp', 'utf8');
    expect(await backend.delete('untracked-del.md')).toEqual({ deleted: true });
    expect(await backend.stat('untracked-del.md')).toBeNull();
  });

  it('lists history, clamps limits, and returns empty for missing or unborn repositories', async () => {
    const dataDir = await makeTempDir();
    const repoDir = getMemoryRepoDir('history', dataDir);
    const backend = new LocalFsMemoryBackend({ repoDir, now: makeClock() });
    expect(backend.getLocalPath()).toBe(path.resolve(repoDir));
    expect(await backend.listHistory()).toEqual([]);

    await backend.ensureInitialized();
    expect(await backend.listHistory()).toEqual([]);

    await backend.write(MEMORY_INDEX_FILE, '# Memory v1\n');
    await backend.write('notes/a.md', 'a v1\n');
    await backend.write('notes/b.md', 'b v1\n');
    await backend.write('notes/a.md', 'a v2\n');

    const all = await backend.listHistory();
    expect(all).toHaveLength(4);
    expect(all[0]?.message).toBe('Update notes/a.md');
    expect(all[0]?.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(all[0]?.shortSha.length).toBeGreaterThanOrEqual(7);
    expect(all[0]?.authorName).toBe('Lody Memory');
    expect(all[0]?.authorEmail).toBe('memory@lody.local');
    expect(Number.isNaN(Date.parse(all[0]?.timestamp ?? ''))).toBe(false);

    const limited = await backend.listHistory({ limit: 2 });
    expect(limited).toHaveLength(2);
    expect(await backend.listHistory({ limit: 0 })).toHaveLength(1);
    expect(await backend.listHistory({ limit: 200 })).toHaveLength(4);

    const fileHistory = await backend.listHistory({ path: 'notes/a.md' });
    expect(fileHistory.map((entry) => entry.message)).toEqual([
      'Update notes/a.md',
      'Create notes/a.md',
    ]);

    await expectMemoryErrorCode(backend.listHistory({ path: '../escape.md' }), 'invalid_path');
  });

  it('restores single files and full repositories via forward commits while rejecting symlinks and oversized blobs', async () => {
    const dataDir = await makeTempDir();
    const repoDir = getMemoryRepoDir('revert', dataDir);
    const backend = new LocalFsMemoryBackend({ repoDir, now: makeClock() });
    await backend.write('notes/early.md', 'early without memory\n');
    const preMemorySha = await runGitInspect(repoDir, ['rev-parse', 'HEAD']);

    await backend.write(MEMORY_INDEX_FILE, '# Memory v1\n');
    await backend.write('notes/keep.md', 'line one\nline two\n\n');
    await backend.write('notes/no-nl.md', 'no trailing newline');
    const snapshotSha = await runGitInspect(repoDir, ['rev-parse', 'HEAD']);
    const snapshotShort = snapshotSha.slice(0, 7);

    await backend.write('notes/keep.md', 'modified without newline');
    await backend.write('notes/no-nl.md', 'changed\n');
    await backend.write('notes/later.md', 'added later\n');
    await backend.delete('notes/early.md');
    const headBeforeRevert = await runGitInspect(repoDir, ['rev-parse', 'HEAD']);
    const countBeforeRevert = Number(await runGitInspect(repoDir, ['rev-list', '--count', 'HEAD']));

    await expectMemoryErrorCode(backend.revertCommit('--exec=id'), 'invalid_path');
    await expectMemoryErrorCode(backend.revertCommit('HEAD'), 'invalid_path');
    await expectMemoryErrorCode(backend.revertCommit('deadbee'), 'not_found');

    await expectMemoryErrorCode(
      backend.revertCommit(preMemorySha, { path: MEMORY_INDEX_FILE }),
      'invalid_path'
    );
    expect((await backend.read(MEMORY_INDEX_FILE)).content).toBe('# Memory v1\n');

    expect(await backend.revertCommit(snapshotSha, { path: 'notes/keep.md' })).toEqual({
      restoredFiles: 1,
    });
    expect((await backend.read('notes/keep.md')).content).toBe('line one\nline two\n\n');
    expect(await runGitInspect(repoDir, ['log', '-1', '--format=%s'])).toBe(
      `Restore notes/keep.md from ${snapshotShort}`
    );
    expect(await backend.revertCommit(snapshotSha, { path: 'notes/keep.md' })).toEqual({
      restoredFiles: 0,
    });

    expect(await backend.revertCommit(snapshotSha, { path: 'notes/no-nl.md' })).toEqual({
      restoredFiles: 1,
    });
    expect((await backend.read('notes/no-nl.md')).content).toBe('no trailing newline');

    expect(await backend.revertCommit(snapshotSha, { path: 'notes/later.md' })).toEqual({
      restoredFiles: 1,
    });
    expect(await backend.stat('notes/later.md')).toBeNull();
    expect(await backend.revertCommit(snapshotSha, { path: 'notes/later.md' })).toEqual({
      restoredFiles: 0,
    });

    expect(await runGitInspect(repoDir, ['rev-list', '--count', 'HEAD'])).toBe(
      String(countBeforeRevert + 3)
    );
    expect(await runGitInspect(repoDir, ['rev-list', 'HEAD'])).toContain(headBeforeRevert);

    await backend.write('notes/keep.md', 'dirty v2\n');
    await backend.write('notes/extra.md', 'remove on whole restore\n');
    await backend.delete('notes/no-nl.md');
    const countBeforeWhole = Number(await runGitInspect(repoDir, ['rev-list', '--count', 'HEAD']));

    const wholeResult = await backend.revertCommit(preMemorySha);
    expect(wholeResult.restoredFiles).toBe(3);
    expect((await backend.read('notes/early.md')).content).toBe('early without memory\n');
    expect((await backend.read(MEMORY_INDEX_FILE)).content).toBe('# Memory v1\n');
    expect(await backend.stat('notes/keep.md')).toBeNull();
    expect(await backend.stat('notes/extra.md')).toBeNull();
    expect(await runGitInspect(repoDir, ['log', '-1', '--format=%s'])).toBe(
      `Restore repository from ${preMemorySha.slice(0, 7)}`
    );
    expect(Number(await runGitInspect(repoDir, ['rev-list', '--count', 'HEAD']))).toBe(
      countBeforeWhole + 1
    );

    const symlinkTarget = path.join(await makeTempDir('lody-memory-sym-'), 'outside.txt');
    await fs.writeFile(symlinkTarget, 'secret\n', 'utf8');
    await fs.symlink(symlinkTarget, path.join(repoDir, 'evil-link.md'));
    await runGitWrite(repoDir, ['add', 'evil-link.md']);
    await runGitWrite(repoDir, ['commit', '--no-verify', '-m', 'Add symlink']);
    const symlinkSha = await runGitInspect(repoDir, ['rev-parse', 'HEAD']);
    await fs.unlink(path.join(repoDir, 'evil-link.md'));

    await backend.write('notes/early.md', 'stay intact\n');
    await expectMemoryErrorCode(
      backend.revertCommit(symlinkSha, { path: 'evil-link.md' }),
      'invalid_path'
    );
    await expectMemoryErrorCode(backend.revertCommit(symlinkSha), 'invalid_path');
    expect((await backend.read('notes/early.md')).content).toBe('stay intact\n');

    const hugePath = path.join(repoDir, 'huge.md');
    await fs.writeFile(hugePath, 'x'.repeat(MEMORY_FILE_MAX_BYTES + 1), 'utf8');
    await runGitWrite(repoDir, ['rm', '--cached', 'evil-link.md']);
    await runGitWrite(repoDir, ['add', 'huge.md']);
    await runGitWrite(repoDir, ['commit', '--no-verify', '-m', 'Add huge file']);
    const hugeSha = await runGitInspect(repoDir, ['rev-parse', 'HEAD']);
    await fs.unlink(hugePath);
    await backend.write('notes/early.md', 'still intact\n');

    await expectMemoryErrorCode(
      backend.revertCommit(hugeSha, { path: 'huge.md' }),
      'payload_too_large'
    );
    await expectMemoryErrorCode(backend.revertCommit(hugeSha), 'payload_too_large');
    expect((await backend.read('notes/early.md')).content).toBe('still intact\n');
  });
});

describe('MemoryRepoService', () => {
  it('creates, updates, enforces visibility, searches across repos, and reads bootstrap context', async () => {
    const dataDir = await makeTempDir();
    const repo = await LoroRepo.create({});
    const clock = makeClock();
    const service = new MemoryRepoService({
      repo,
      workspaceId: WORKSPACE_ID,
      machineId: MACHINE_ID,
      userId: OWNER_USER_ID,
      cloudMemory: null,
      dataDir,
      logger: silentLogger,
      now: clock,
    });

    expect(await service.getCloudStatus()).toEqual({
      available: false,
      provisioned: false,
      reason: 'unavailable',
    });

    const teamRepo = await service.createRepo(
      {
        name: 'Team Architecture',
        description: 'Shared notes',
        visibility: 'workspace',
        initialSoul: '  # Team Soul\n  ',
        initialFiles: {
          'notes/deploy.md':
            '- Rollout uses [[runbooks/canary|canary]] strategy [source: incident-42; confidence: high]\n',
        },
      },
      OWNER_USER_ID
    );
    expect(teamRepo.id).toBe('team-architecture');
    expect(teamRepo.storage).toEqual({ kind: 'local', machineId: MACHINE_ID });
    expect(teamRepo.revision).toBe(1);

    const privateRepo = await service.createRepo(
      {
        id: 'private-journal',
        name: 'Private Journal',
        visibility: 'private',
        initialFiles: {
          'entry.md': 'Secret rollout canary thought\n',
        },
      },
      OWNER_USER_ID
    );
    expect(privateRepo.visibility).toBe('private');

    await expectMemoryErrorCode(
      service.createRepo({ id: 'private-journal', name: 'Duplicate' }, OWNER_USER_ID),
      'already_exists'
    );
    await expectMemoryErrorCode(
      service.createRepo({ name: 'Cloud Blocked', storageKind: 'cloud' }, OWNER_USER_ID),
      'unavailable'
    );

    const flockHandle = await repo.openFlockDoc(getWorkspaceFlockDocId(WORKSPACE_ID));
    writeMemoryRepoToFlock(
      flockHandle.flock,
      createMemoryRepoDoc({
        id: 'remote-machine-repo',
        name: 'Remote Machine',
        ownerUserId: OWNER_USER_ID,
        visibility: 'workspace',
        storage: { kind: 'local', machineId: OTHER_MACHINE_ID },
        createdAt: clock(),
      })
    );

    expect(
      (await service.readFile(teamRepo.id, MEMBER_USER_ID, 'notes/deploy.md')).content
    ).toContain('canary');
    await expectMemoryErrorCode(
      service.readFile(privateRepo.id, MEMBER_USER_ID, 'entry.md'),
      'access_denied'
    );
    await expectMemoryErrorCode(
      service.updateRepo({ memoryId: teamRepo.id, name: 'Hijacked' }, MEMBER_USER_ID),
      'access_denied'
    );

    const updated = await service.updateRepo(
      { memoryId: teamRepo.id, name: 'Core Architecture', description: '' },
      OWNER_USER_ID
    );
    expect(updated.name).toBe('Core Architecture');
    expect(updated.description).toBeUndefined();
    expect(updated.revision).toBe(2);

    const scopedHits = await service.search(teamRepo.id, OWNER_USER_ID, { query: 'canary' });
    expect(scopedHits).toHaveLength(1);
    expect(scopedHits[0]).toMatchObject({
      path: 'notes/deploy.md',
      line: 1,
      metadata: { source: 'incident-42', confidence: 'high' },
      links: ['runbooks/canary'],
    });
    expect(scopedHits[0]?.memoryId).toBeUndefined();

    const filenameHits = await service.search(teamRepo.id, OWNER_USER_ID, { query: 'deploy' });
    expect(filenameHits.some((hit) => hit.path === 'notes/deploy.md')).toBe(true);

    const ownerAll = await service.searchAll(OWNER_USER_ID, 'canary');
    expect(ownerAll.map((hit) => hit.memoryId).sort()).toEqual([
      'private-journal',
      'team-architecture',
    ]);

    const memberAll = await service.searchAll(MEMBER_USER_ID, 'canary');
    expect(memberAll.map((hit) => hit.memoryId)).toEqual(['team-architecture']);

    expect(
      await service.readBootstrapContext(
        { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: teamRepo.id },
        MEMBER_USER_ID
      )
    ).toEqual({
      memoryId: teamRepo.id,
      soulMarkdown: '# Team Soul',
      indexMarkdown: '# Memory\n\n## Index',
    });
    expect(
      await service.readBootstrapContext(
        { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: privateRepo.id },
        MEMBER_USER_ID
      )
    ).toBeNull();
    expect(
      await service.readBootstrapContext(
        { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: privateRepo.id },
        ''
      )
    ).toBeNull();
    expect(
      await service.readBootstrapContext(
        { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: 'remote-machine-repo' },
        OWNER_USER_ID
      )
    ).toBeNull();
    expect(
      await service.readBootstrapContext(
        { providerId: 'nowledge-mem', memoryId: 'ext-1' },
        OWNER_USER_ID
      )
    ).toBeNull();
  });

  it('migrates storage local -> cloud without .git and cloud -> local preserving memoryId and initializing git', async () => {
    const dataDir = await makeTempDir();
    const repo = await LoroRepo.create({});
    const cloud = createFakeCloudMemoryPort();
    const service = new MemoryRepoService({
      repo,
      workspaceId: WORKSPACE_ID,
      machineId: MACHINE_ID,
      userId: OWNER_USER_ID,
      cloudMemory: cloud.port,
      dataDir,
      logger: silentLogger,
      now: makeClock(),
    });

    const created = await service.createRepo(
      {
        id: 'portable',
        name: 'Portable',
        visibility: 'workspace',
        initialFiles: { 'notes/one.md': 'first\n' },
      },
      OWNER_USER_ID
    );
    await expectMemoryErrorCode(
      service.migrateStorage(created.id, 'cloud', MEMBER_USER_ID),
      'access_denied'
    );

    const noopLocal = await service.migrateStorage(created.id, 'local', OWNER_USER_ID);
    expect(noopLocal.migratedFiles).toBe(0);

    const toCloud = await service.migrateStorage(created.id, 'cloud', OWNER_USER_ID);
    expect(toCloud.migratedFiles).toBe(3);
    expect(toCloud.repo.storage).toEqual({ kind: 'cloud' });
    expect(toCloud.repo.id).toBe('portable');
    expect(cloud.provisionCalls).toBe(1);

    const cloudFiles = cloud.filesByRepo.get(`${WORKSPACE_ID}:shared:${OWNER_USER_ID}:portable`);
    expect(cloudFiles).toBeDefined();
    expect([...(cloudFiles?.keys() ?? [])].sort()).toEqual([
      'MEMORY.md',
      'SOUL.md',
      'notes/one.md',
    ]);
    expect([...(cloudFiles?.keys() ?? [])].some((key) => key.includes('.git'))).toBe(false);

    await expectMemoryErrorCode(
      service.deleteFile('portable', OWNER_USER_ID, MEMORY_INDEX_FILE),
      'invalid_path'
    );
    await expectMemoryErrorCode(
      service.moveFile('portable', OWNER_USER_ID, MEMORY_INDEX_FILE, 'moved.md'),
      'invalid_path'
    );

    const localDir = getMemoryRepoDir('portable', dataDir);
    await fs.rm(localDir, { recursive: true, force: true });
    await service.writeFile('portable', OWNER_USER_ID, 'notes/two.md', 'from cloud\n');

    const toLocal = await service.migrateStorage('portable', 'local', OWNER_USER_ID);
    expect(toLocal.migratedFiles).toBe(4);
    expect(toLocal.repo.storage).toEqual({ kind: 'local', machineId: MACHINE_ID });
    expect(toLocal.repo.id).toBe('portable');

    const restoredGit = await fs.lstat(path.join(localDir, '.git'));
    expect(restoredGit.isDirectory()).toBe(true);
    expect((await service.readFile('portable', OWNER_USER_ID, 'notes/two.md')).content).toBe(
      'from cloud\n'
    );
    const tracked = (await runGitInspect(localDir, ['ls-files'])).split('\n').sort();
    expect(tracked).toEqual(['MEMORY.md', 'SOUL.md', 'notes/one.md', 'notes/two.md']);
  });

  it('rejects workspace mismatches and maps RPC actions and backend errors', async () => {
    const dataDir = await makeTempDir();
    const repo = await LoroRepo.create({});
    const cloud = createFakeCloudMemoryPort({
      status: { available: true, provisioned: true },
    });
    const service = new MemoryRepoService({
      repo,
      workspaceId: WORKSPACE_ID,
      machineId: MACHINE_ID,
      userId: OWNER_USER_ID,
      cloudMemory: cloud.port,
      dataDir,
      logger: silentLogger,
      now: makeClock(),
    });

    const mismatch = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc({ action: 'cloudStatus', workspaceId: 'ws-other' }, OWNER_USER_ID)
    );
    expect(mismatch).toEqual({
      type: 'machine/memory-repo',
      ok: false,
      errorCode: 'access_denied',
      error: 'Memory repository workspace mismatch',
    });

    const status = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc({ action: 'cloudStatus', workspaceId: WORKSPACE_ID }, OWNER_USER_ID)
    );
    expect(status).toEqual({
      type: 'machine/memory-repo',
      ok: true,
      cloudStatus: { available: true, provisioned: true },
    });

    const created = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'createRepo',
          workspaceId: WORKSPACE_ID,
          id: 'rpc-cloud',
          name: 'RPC Cloud',
          storageKind: 'cloud',
        },
        OWNER_USER_ID
      )
    );
    expect(created.ok).toBe(true);
    expect(created.repo?.storage).toEqual({ kind: 'cloud' });

    const written = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'writeFile',
          workspaceId: WORKSPACE_ID,
          memoryId: 'rpc-cloud',
          path: 'note.md',
          content: 'alpha',
          expectedRevision: 0,
        },
        OWNER_USER_ID
      )
    );
    expect(written.ok).toBe(true);
    expect(written.writeResult?.revision).toBe(1);

    const conflict = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'writeFile',
          workspaceId: WORKSPACE_ID,
          memoryId: 'rpc-cloud',
          path: 'note.md',
          content: 'beta',
          expectedRevision: 9,
        },
        OWNER_USER_ID
      )
    );
    expect(conflict.ok).toBe(false);
    expect(conflict.errorCode).toBe('conflict');
    expect(conflict.revision).toBe(1);

    const createConflict = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'writeFile',
          workspaceId: WORKSPACE_ID,
          memoryId: 'rpc-cloud',
          path: 'note.md',
          content: 'beta',
          expectedRevision: 0,
        },
        OWNER_USER_ID
      )
    );
    expect(createConflict.ok).toBe(false);
    expect(createConflict.errorCode).toBe('conflict');
    expect(createConflict.revision).toBe(1);

    const readOk = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'readFile',
          workspaceId: WORKSPACE_ID,
          memoryId: 'rpc-cloud',
          path: 'note.md',
        },
        OWNER_USER_ID
      )
    );
    expect(readOk.ok).toBe(true);
    expect(readOk.file?.content).toBe('alpha');

    const updatedRepo = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'updateRepo',
          workspaceId: WORKSPACE_ID,
          memoryId: 'rpc-cloud',
          name: 'RPC Cloud Updated',
        },
        OWNER_USER_ID
      )
    );
    expect(updatedRepo.ok).toBe(true);
    expect(updatedRepo.repo?.name).toBe('RPC Cloud Updated');

    const missing = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'readFile',
          workspaceId: WORKSPACE_ID,
          memoryId: 'rpc-cloud',
          path: 'does-not-exist.md',
        },
        OWNER_USER_ID
      )
    );
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe('not_found');

    const moved = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'moveFile',
          workspaceId: WORKSPACE_ID,
          memoryId: 'rpc-cloud',
          fromPath: 'note.md',
          toPath: 'renamed.md',
        },
        OWNER_USER_ID
      )
    );
    expect(moved.ok).toBe(true);

    const listed = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        { action: 'listFiles', workspaceId: WORKSPACE_ID, memoryId: 'rpc-cloud' },
        OWNER_USER_ID
      )
    );
    expect(listed.ok).toBe(true);
    expect(listed.entries?.map((entry) => entry.path)).toContain('renamed.md');

    const deleted = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'deleteFile',
          workspaceId: WORKSPACE_ID,
          memoryId: 'rpc-cloud',
          path: 'renamed.md',
        },
        OWNER_USER_ID
      )
    );
    expect(deleted).toEqual({ type: 'machine/memory-repo', ok: true, deleted: true });

    const searched = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'search',
          workspaceId: WORKSPACE_ID,
          memoryId: 'rpc-cloud',
          query: 'Memory',
        },
        OWNER_USER_ID
      )
    );
    expect(searched.ok).toBe(true);

    const searchedAll = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        { action: 'searchAll', workspaceId: WORKSPACE_ID, query: 'Memory' },
        OWNER_USER_ID
      )
    );
    expect(searchedAll.ok).toBe(true);
    expect(searchedAll.hits?.length).toBeGreaterThan(0);

    const migrated = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'migrateStorage',
          workspaceId: WORKSPACE_ID,
          memoryId: 'rpc-cloud',
          targetKind: 'local',
        },
        OWNER_USER_ID
      )
    );
    expect(migrated.ok).toBe(true);
    expect(migrated.repo?.storage).toEqual({ kind: 'local', machineId: MACHINE_ID });
    expect(migrated.migratedFiles).toBe(2);

    const failingCloud = createFakeCloudMemoryPort({
      status: { available: true, provisioned: true },
      onReadError: () => new Error('transient network failure'),
    });
    const flakyService = new MemoryRepoService({
      repo,
      workspaceId: WORKSPACE_ID,
      machineId: MACHINE_ID,
      userId: OWNER_USER_ID,
      cloudMemory: failingCloud.port,
      dataDir,
      logger: silentLogger,
      now: makeClock(),
    });
    const flakyRepo = await flakyService.createRepo(
      { id: 'flaky-cloud', name: 'Flaky', storageKind: 'cloud' },
      OWNER_USER_ID
    );
    expect(
      await flakyService.readBootstrapContext(
        { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: flakyRepo.id },
        OWNER_USER_ID
      )
    ).toBeNull();
  });

  it('serves getRepoInfo, listHistory, revertCommit, and deleteRepo with ownership and host guards', async () => {
    const dataDir = await makeTempDir();
    const repo = await LoroRepo.create({});
    const clock = makeClock();
    const cloud = createFakeCloudMemoryPort({
      status: { available: true, provisioned: true },
    });
    const service = new MemoryRepoService({
      repo,
      workspaceId: WORKSPACE_ID,
      machineId: MACHINE_ID,
      userId: OWNER_USER_ID,
      cloudMemory: cloud.port,
      dataDir,
      logger: silentLogger,
      now: clock,
    });

    const localDoc = await service.createRepo(
      {
        id: 'local-hist',
        name: 'Local History',
        visibility: 'private',
        initialFiles: { 'notes/doc.md': 'v1\n' },
      },
      OWNER_USER_ID
    );
    const cloudDoc = await service.createRepo(
      {
        id: 'cloud-hist',
        name: 'Cloud History',
        visibility: 'workspace',
        storageKind: 'cloud',
      },
      OWNER_USER_ID
    );
    const flockHandle = await repo.openFlockDoc(getWorkspaceFlockDocId(WORKSPACE_ID));
    writeMemoryRepoToFlock(
      flockHandle.flock,
      createMemoryRepoDoc({
        id: 'remote-hist',
        name: 'Remote History',
        ownerUserId: OWNER_USER_ID,
        visibility: 'workspace',
        storage: { kind: 'local', machineId: OTHER_MACHINE_ID },
        createdAt: clock(),
      })
    );

    const localInfo = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        { action: 'getRepoInfo', workspaceId: WORKSPACE_ID, memoryId: localDoc.id },
        OWNER_USER_ID
      )
    );
    expect(localInfo.ok).toBe(true);
    expect(localInfo.localPath).toBe(path.resolve(getMemoryRepoDir(localDoc.id, dataDir)));

    const cloudInfo = await service.getRepoInfo(cloudDoc.id, MEMBER_USER_ID);
    expect(cloudInfo.localPath).toBeUndefined();

    const remoteInfo = await service.getRepoInfo('remote-hist', OWNER_USER_ID);
    expect(remoteInfo.localPath).toBeUndefined();

    await expectMemoryErrorCode(service.getRepoInfo(localDoc.id, MEMBER_USER_ID), 'access_denied');
    await expectMemoryErrorCode(service.getRepoInfo('missing-repo', OWNER_USER_ID), 'not_found');

    await service.writeFile(localDoc.id, OWNER_USER_ID, 'notes/doc.md', 'v2\n');
    const historyReply = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'listHistory',
          workspaceId: WORKSPACE_ID,
          memoryId: localDoc.id,
          path: 'notes/doc.md',
        },
        OWNER_USER_ID
      )
    );
    expect(historyReply.ok).toBe(true);
    expect(historyReply.commits).toHaveLength(2);
    const initialSha = historyReply.commits?.[1]?.sha ?? '';

    const revertReply = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'revertCommit',
          workspaceId: WORKSPACE_ID,
          memoryId: localDoc.id,
          sha: initialSha,
          path: 'notes/doc.md',
        },
        OWNER_USER_ID
      )
    );
    expect(revertReply).toEqual({
      type: 'machine/memory-repo',
      ok: true,
      restoredFiles: 1,
    });
    expect((await service.readFile(localDoc.id, OWNER_USER_ID, 'notes/doc.md')).content).toBe(
      'v1\n'
    );

    expect(await service.listHistory(cloudDoc.id, OWNER_USER_ID)).toEqual([]);
    await expectMemoryErrorCode(
      service.revertCommit(cloudDoc.id, OWNER_USER_ID, initialSha),
      'unavailable'
    );
    await expectMemoryErrorCode(service.listHistory('remote-hist', OWNER_USER_ID), 'unavailable');
    await expectMemoryErrorCode(
      service.revertCommit('remote-hist', OWNER_USER_ID, initialSha),
      'unavailable'
    );

    await service.updateRepo({ memoryId: localDoc.id, isArchived: true }, OWNER_USER_ID);
    await expectMemoryErrorCode(service.getRepoInfo(localDoc.id, OWNER_USER_ID), 'access_denied');
    await expectMemoryErrorCode(
      service.deleteRepo(localDoc.id, MEMBER_USER_ID, { deleteLocalFiles: true }),
      'access_denied'
    );
    expect(await service.getRepoDoc(localDoc.id)).not.toBeNull();

    const keptDir = getMemoryRepoDir(localDoc.id, dataDir);
    const deleteKeep = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc(
        {
          action: 'deleteRepo',
          workspaceId: WORKSPACE_ID,
          memoryId: localDoc.id,
          deleteLocalFiles: false,
        },
        OWNER_USER_ID
      )
    );
    expect(deleteKeep).toEqual({ type: 'machine/memory-repo', ok: true, deleted: true });
    expect(await service.getRepoDoc(localDoc.id)).toBeNull();
    expect((await fs.lstat(keptDir)).isDirectory()).toBe(true);

    const removeDoc = await service.createRepo(
      { id: 'local-remove', name: 'Local Remove', visibility: 'private' },
      OWNER_USER_ID
    );
    await service.updateRepo({ memoryId: removeDoc.id, isArchived: true }, OWNER_USER_ID);
    const removedDir = getMemoryRepoDir(removeDoc.id, dataDir);
    const deleteRemove = await service.deleteRepo(removeDoc.id, OWNER_USER_ID, {
      deleteLocalFiles: true,
    });
    expect(deleteRemove).toEqual({ deleted: true });
    expect(await service.getRepoDoc(removeDoc.id)).toBeNull();
    await expect(fs.lstat(removedDir)).rejects.toThrow();

    await expectMemoryErrorCode(
      service.deleteRepo('remote-hist', OWNER_USER_ID, { deleteLocalFiles: true }),
      'unavailable'
    );
    expect(await service.getRepoDoc('remote-hist')).not.toBeNull();
    expect(
      await service.deleteRepo('remote-hist', OWNER_USER_ID, { deleteLocalFiles: false })
    ).toEqual({
      deleted: true,
    });
    expect(await service.getRepoDoc('remote-hist')).toBeNull();

    const outsideTarget = await makeTempDir('lody-memory-symlink-repo-');
    const symlinkRepoDir = getMemoryRepoDir('symlink-repo', dataDir);
    await fs.mkdir(path.dirname(symlinkRepoDir), { recursive: true });
    await fs.symlink(outsideTarget, symlinkRepoDir);
    writeMemoryRepoToFlock(
      flockHandle.flock,
      createMemoryRepoDoc({
        id: 'symlink-repo',
        name: 'Symlink Repo',
        ownerUserId: OWNER_USER_ID,
        visibility: 'private',
        storage: { kind: 'local', machineId: MACHINE_ID },
        createdAt: clock(),
      })
    );
    await expectMemoryErrorCode(
      service.deleteRepo('symlink-repo', OWNER_USER_ID, { deleteLocalFiles: true }),
      'invalid_path'
    );
    expect(await service.getRepoDoc('symlink-repo')).not.toBeNull();
    expect((await fs.lstat(outsideTarget)).isDirectory()).toBe(true);
  });

  it('drives MemoryRepoService over the CloudFS proxy, Drive9 /v1/fs/* + /v2/uploads/*, CAS reads/history, and migration guards', async () => {
    expect(() =>
      createCloudFsControlHttpClient({
        apiBaseUrl: 'http://cloud.example.com',
        getBearerToken: () => 'tok',
      })
    ).toThrow(CloudMemoryHttpError);

    // In-memory mock Drive9 regional server (files keyed by normalized absolute POSIX path).
    const drive9Files = new Map<string, { content: string; revision: number; mtime: number }>();
    const activeUploads = new Map<
      string,
      {
        path: string;
        totalSize: number;
        expectedRevision?: number;
        partSize: number;
        parts: Map<number, { data: Buffer; etag: string }>;
      }
    >();
    const abortedUploads: string[] = [];
    const controlCalls: string[] = [];
    const tokenRequests: Array<{ prefix?: string; access?: string; provision?: boolean }> = [];
    let currentDrive9Token = 'd9_tok_1';
    let tokenMintCount = 0;
    let uploadSeq = 0;
    let rejectGlobalHost = false;
    let omitHeadRevision = false;
    let corruptHeadSize = false;
    let failPresignedPut = false;
    let mutateOnceDuringGet: { path: string; nextContent: string } | null = null;
    const presignedAuthHeadersSeen: Array<string | undefined> = [];

    const readBufferBody = async (req: IncomingMessage): Promise<Buffer> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    };
    const readTextBody = async (req: IncomingMessage): Promise<string> =>
      (await readBufferBody(req)).toString('utf8');

    const sendJson = (
      res: ServerResponse,
      status: number,
      body: unknown,
      extraHeaders?: Record<string, string>
    ) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) });
      res.end(JSON.stringify(body));
    };

    let drive9BaseUrl = '';
    const drive9Server = createServer(async (req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');

      // Simulated S3 presigned part upload target (no Lody/Drive9 Bearer auth allowed).
      if (parsed.pathname.startsWith('/s3-parts/')) {
        presignedAuthHeadersSeen.push(req.headers.authorization);
        if (failPresignedPut) {
          res.writeHead(500);
          res.end('s3 error');
          return;
        }
        const [, , uploadId, partNumRaw] = parsed.pathname.split('/');
        const upload = activeUploads.get(uploadId ?? '');
        const partNumber = Number(partNumRaw);
        if (!upload || !Number.isInteger(partNumber)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const data = await readBufferBody(req);
        const etag = `"etag-${uploadId}-${partNumber}"`;
        upload.parts.set(partNumber, { data, etag });
        res.writeHead(200, { ETag: etag });
        res.end();
        return;
      }

      if (req.headers.authorization !== `Bearer ${currentDrive9Token}`) {
        sendJson(res, 401, { error: 'token expired' });
        return;
      }

      // Drive9 /v2/uploads/* multipart endpoints.
      if (req.method === 'POST' && parsed.pathname === '/v2/uploads/initiate') {
        const payload = JSON.parse(await readTextBody(req)) as {
          path: string;
          total_size: number;
          expected_revision?: number;
        };
        const existing = drive9Files.get(payload.path);
        if (payload.expected_revision !== undefined) {
          const actual = existing?.revision ?? 0;
          if (payload.expected_revision !== actual) {
            sendJson(res, 409, { error: 'revision conflict', server_revision: actual });
            return;
          }
        }
        uploadSeq += 1;
        const uploadId = `up_${uploadSeq}`;
        const partSize = 32_768;
        const totalParts = Math.max(1, Math.ceil(payload.total_size / partSize));
        activeUploads.set(uploadId, {
          path: payload.path,
          totalSize: payload.total_size,
          expectedRevision: payload.expected_revision,
          partSize,
          parts: new Map(),
        });
        sendJson(res, 200, { upload_id: uploadId, part_size: partSize, total_parts: totalParts });
        return;
      }

      const v2Match = /^\/v2\/uploads\/([^/]+)\/(presign-batch|presign|complete|abort)$/.exec(
        parsed.pathname
      );
      if (req.method === 'POST' && v2Match) {
        const uploadId = decodeURIComponent(v2Match[1]!);
        const action = v2Match[2]!;
        if (action === 'abort') {
          activeUploads.delete(uploadId);
          abortedUploads.push(uploadId);
          sendJson(res, 200, { ok: true });
          return;
        }
        const upload = activeUploads.get(uploadId);
        if (!upload) {
          sendJson(res, 404, { error: 'upload not found' });
          return;
        }
        if (action === 'presign-batch') {
          const payload = JSON.parse(await readTextBody(req)) as {
            parts: Array<{ part_number: number }>;
          };
          const parts = payload.parts.map(({ part_number }) => {
            const start = (part_number - 1) * upload.partSize;
            const size = Math.max(0, Math.min(upload.partSize, upload.totalSize - start));
            return {
              number: part_number,
              url: `${drive9BaseUrl}/s3-parts/${uploadId}/${part_number}?X-Amz-Signature=secret-sig-123`,
              size,
              headers: { 'x-test-part': String(part_number) },
            };
          });
          sendJson(res, 200, { parts });
          return;
        }
        if (action === 'complete') {
          const payload = JSON.parse(await readTextBody(req)) as {
            parts: Array<{ number: number; etag: string }>;
          };
          const chunks: Buffer[] = [];
          for (const part of payload.parts) {
            const stored = upload.parts.get(part.number);
            if (!stored || stored.etag !== part.etag) {
              sendJson(res, 400, { error: 'etag mismatch' });
              return;
            }
            chunks.push(stored.data);
          }
          const combined = Buffer.concat(chunks).toString('utf8');
          const existing = drive9Files.get(upload.path);
          if (upload.expectedRevision !== undefined) {
            const actual = existing?.revision ?? 0;
            if (upload.expectedRevision !== actual) {
              sendJson(res, 409, { error: 'revision conflict', server_revision: actual });
              return;
            }
          }
          const nextRev = (existing?.revision ?? 0) + 1;
          drive9Files.set(upload.path, {
            content: combined,
            revision: nextRev,
            mtime: 1_700_000_000,
          });
          activeUploads.delete(uploadId);
          sendJson(res, 200, { revision: nextRev }, { 'X-Dat9-Revision': String(nextRev) });
          return;
        }
      }

      if (!parsed.pathname.startsWith('/v1/fs')) {
        sendJson(res, 404, { error: 'unknown route' });
        return;
      }
      const rawSuffix = parsed.pathname.slice('/v1/fs'.length) || '/';
      const absPath =
        '/' +
        rawSuffix
          .split('/')
          .filter(Boolean)
          .map((seg) => decodeURIComponent(seg))
          .join('/');

      if (req.method === 'HEAD') {
        const file = drive9Files.get(absPath);
        if (!file) {
          res.writeHead(404);
          res.end();
          return;
        }
        const headers: Record<string, string> = {
          'Content-Length': String(
            corruptHeadSize ? 9999 : Buffer.byteLength(file.content, 'utf8')
          ),
          'X-Dat9-IsDir': 'false',
          'X-Dat9-Mtime': String(file.mtime),
        };
        if (!omitHeadRevision) {
          headers['X-Dat9-Revision'] = String(file.revision);
        }
        res.writeHead(200, headers);
        res.end();
        return;
      }

      if (req.method === 'GET' && parsed.searchParams.has('list')) {
        const prefix = absPath === '/' ? '/' : `${absPath}/`;
        const seenDirs = new Set<string>();
        const entries: Array<{
          name: string;
          size: number;
          isDir: boolean;
          mtime: number;
          revision?: number;
        }> = [];
        for (const [key, val] of drive9Files.entries()) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          if (!rest) continue;
          const slash = rest.indexOf('/');
          if (slash === -1) {
            entries.push({
              name: rest,
              size: Buffer.byteLength(val.content, 'utf8'),
              isDir: false,
              mtime: val.mtime,
              revision: val.revision,
            });
          } else {
            const dirName = rest.slice(0, slash);
            if (!seenDirs.has(dirName)) {
              seenDirs.add(dirName);
              entries.push({ name: dirName, size: 0, isDir: true, mtime: val.mtime });
            }
          }
        }
        sendJson(res, 200, { entries, next: '' });
        return;
      }

      if (req.method === 'GET' && parsed.searchParams.has('grep')) {
        const needle = (parsed.searchParams.get('grep') ?? '').toLowerCase();
        const prefix = absPath === '/' ? '/' : `${absPath}/`;
        const hits: Array<{ path: string; size_bytes: number; snippet: string }> = [];
        for (const [key, val] of drive9Files.entries()) {
          if (!key.startsWith(prefix)) continue;
          const line = val.content.split('\n').find((l) => l.toLowerCase().includes(needle));
          if (line !== undefined) {
            hits.push({
              path: key,
              size_bytes: Buffer.byteLength(val.content, 'utf8'),
              snippet: line,
            });
          }
        }
        sendJson(res, 200, hits);
        return;
      }

      if (req.method === 'GET') {
        const file = drive9Files.get(absPath);
        if (!file) {
          sendJson(res, 404, { error: 'not found' });
          return;
        }
        const body = file.content;
        if (mutateOnceDuringGet && mutateOnceDuringGet.path === absPath) {
          // Simulate a concurrent write landing right after GET reads old content and before HEAD-after.
          drive9Files.set(absPath, {
            content: mutateOnceDuringGet.nextContent,
            revision: file.revision + 1,
            mtime: file.mtime + 1,
          });
          mutateOnceDuringGet = null;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(body);
        return;
      }

      if (req.method === 'PUT') {
        const body = await readTextBody(req);
        if (Buffer.byteLength(body, 'utf8') >= 50_000) {
          // Mirror Drive9 upstream refusing >= 50,000 byte inline PUTs.
          sendJson(res, 400, { error: 'large file requires /v2/uploads/initiate' });
          return;
        }
        const existing = drive9Files.get(absPath);
        const expectedHeader = req.headers['x-dat9-expected-revision'];
        if (typeof expectedHeader === 'string') {
          const expected = Number(expectedHeader);
          const actual = existing?.revision ?? 0;
          if (expected !== actual) {
            sendJson(res, 409, { error: 'revision conflict', server_revision: actual });
            return;
          }
        }
        const nextRev = (existing?.revision ?? 0) + 1;
        drive9Files.set(absPath, { content: body, revision: nextRev, mtime: 1_700_000_000 });
        sendJson(res, 200, { revision: nextRev }, { 'X-Dat9-Revision': String(nextRev) });
        return;
      }

      if (req.method === 'POST' && parsed.searchParams.has('rename')) {
        const src = String(req.headers['x-dat9-rename-source'] ?? '');
        const existingFile = drive9Files.get(src);
        if (existingFile) {
          drive9Files.delete(src);
          drive9Files.set(absPath, { ...existingFile, revision: existingFile.revision + 1 });
          sendJson(res, 200, { ok: true });
          return;
        }
        // Directory rename (used for private <-> shared scope moves).
        const srcPrefix = `${src}/`;
        const movedKeys = [...drive9Files.keys()].filter((k) => k.startsWith(srcPrefix));
        if (movedKeys.length === 0) {
          sendJson(res, 404, { error: 'source missing' });
          return;
        }
        for (const key of movedKeys) {
          const val = drive9Files.get(key)!;
          drive9Files.delete(key);
          drive9Files.set(`${absPath}${key.slice(src.length)}`, val);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'DELETE') {
        if (parsed.searchParams.has('recursive')) {
          const prefix = `${absPath}/`;
          for (const key of [...drive9Files.keys()]) {
            if (key === absPath || key.startsWith(prefix)) drive9Files.delete(key);
          }
          res.writeHead(204);
          res.end();
          return;
        }
        const existing = drive9Files.get(absPath);
        if (!existing) {
          sendJson(res, 404, { error: 'not found' });
          return;
        }
        drive9Files.delete(absPath);
        res.writeHead(204);
        res.end();
        return;
      }

      sendJson(res, 404, { error: 'unhandled' });
    });

    await new Promise<void>((resolve) => drive9Server.listen(0, '127.0.0.1', () => resolve()));
    const drive9Addr = drive9Server.address();
    if (!drive9Addr || typeof drive9Addr === 'string') {
      drive9Server.close();
      throw new Error('Failed to bind mock Drive9 server');
    }
    drive9BaseUrl = `http://127.0.0.1:${drive9Addr.port}`;

    // Minimal CloudFS control plane + trusted proxy boundary enforcing private namespace & immutable history.
    const controlServer = createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer cli-token-123') {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const urlPath = req.url ?? '';
      controlCalls.push(`${req.method} ${urlPath}`);
      if (urlPath.endsWith('/cloudfs/status')) {
        sendJson(res, 200, {
          available: true,
          provisioned: tokenMintCount > 0,
          region: 'aws-us-east-1',
          endpoint: drive9BaseUrl,
        });
        return;
      }
      if (urlPath.endsWith('/cloudfs/token')) {
        const body = JSON.parse((await readTextBody(req)) || '{}') as {
          prefix?: string;
          access?: string;
          provision?: boolean;
        };
        tokenRequests.push(body);
        tokenMintCount += 1;
        sendJson(res, 200, {
          region: 'aws-us-east-1',
          endpoint: rejectGlobalHost ? 'https://api.drive9.ai' : drive9BaseUrl,
          token: currentDrive9Token,
          expiresAtMs: Date.now() + 300_000,
        });
        return;
      }
      const proxyIdx = urlPath.indexOf('/cloudfs/proxy');
      if (proxyIdx !== -1) {
        const forwardedSuffix = urlPath.slice(proxyIdx + '/cloudfs/proxy'.length);
        const body =
          req.method === 'PUT' || req.method === 'POST' ? await readTextBody(req) : undefined;
        const fwdHeaders: Record<string, string> = {
          Authorization: `Bearer ${currentDrive9Token}`,
        };
        for (const [k, v] of Object.entries(req.headers)) {
          if (
            typeof v === 'string' &&
            (k.toLowerCase().startsWith('x-dat9-') || k.toLowerCase() === 'content-type')
          ) {
            fwdHeaders[k] = v;
          }
        }
        const upstream = await fetch(`${drive9BaseUrl}${forwardedSuffix}`, {
          method: req.method,
          headers: fwdHeaders,
          ...(body !== undefined ? { body } : {}),
        });
        const upstreamHeaders: Record<string, string> = {};
        upstream.headers.forEach((v, k) => {
          upstreamHeaders[k] = v;
        });
        res.writeHead(upstream.status, upstreamHeaders);
        res.end(Buffer.from(await upstream.arrayBuffer()));
        return;
      }
      sendJson(res, 404, { error: 'unknown control route' });
    });

    await new Promise<void>((resolve) => controlServer.listen(0, '127.0.0.1', () => resolve()));
    const controlAddr = controlServer.address();
    if (!controlAddr || typeof controlAddr === 'string') {
      drive9Server.close();
      controlServer.close();
      throw new Error('Failed to bind mock control server');
    }
    const controlBaseUrl = `http://127.0.0.1:${controlAddr.port}`;

    try {
      const dataDir = await makeTempDir();
      const repo = await LoroRepo.create({});
      const clock = makeClock();
      const cloudPort = createCloudFsMemoryStoragePort({
        apiBaseUrl: controlBaseUrl,
        getBearerToken: () => 'cli-token-123',
        now: clock,
      });
      const service = new MemoryRepoService({
        repo,
        workspaceId: WORKSPACE_ID,
        machineId: MACHINE_ID,
        userId: OWNER_USER_ID,
        cloudMemory: cloudPort,
        dataDir,
        logger: silentLogger,
        now: clock,
      });

      // 1. Rejects global `https://api.drive9.ai` endpoint returned by misconfigured control plane.
      rejectGlobalHost = true;
      await expectMemoryErrorCode(
        service.createRepo(
          { id: 'bad-host', name: 'Bad Host', storageKind: 'cloud' },
          OWNER_USER_ID
        ),
        'unavailable'
      );
      rejectGlobalHost = false;

      // 2. Creates private cloud repo under `/memories/private/<owner>/<id>` + `/_history/memories/private/<owner>/<id>`.
      // `ensureProvisioned` requests only read-only `/memories/shared` scope (never root `/` write).
      const created = await service.createRepo(
        {
          id: 'cloud-drive9',
          name: 'Cloud Drive9',
          storageKind: 'cloud',
          visibility: 'private',
          initialSoul: '# Soul v1\n',
        },
        OWNER_USER_ID
      );
      expect(tokenRequests.at(-1)).toEqual({
        provision: true,
        prefix: '/memories/shared',
        access: 'read',
      });
      expect(drive9Files.has(`/memories/private/${OWNER_USER_ID}/cloud-drive9/SOUL.md`)).toBe(true);
      expect(
        drive9Files.has(`/_history/memories/private/${OWNER_USER_ID}/cloud-drive9/HEAD.json`)
      ).toBe(true);

      // 3. `read` runs HEAD -> GET -> HEAD consistency check; concurrent write mid-read retries instead of pairing stale body with new rev.
      mutateOnceDuringGet = {
        path: `/memories/private/${OWNER_USER_ID}/cloud-drive9/SOUL.md`,
        nextContent: '# Soul raced-v2\n',
      };
      const consistentRead = await service.readFile(created.id, OWNER_USER_ID, 'SOUL.md');
      expect(consistentRead.content).toBe('# Soul raced-v2\n');
      expect(consistentRead.revision).toBe(2);

      omitHeadRevision = true;
      await expectMemoryErrorCode(
        service.readFile(created.id, OWNER_USER_ID, 'SOUL.md'),
        'unavailable'
      );
      omitHeadRevision = false;

      // 4. CAS conflict surfaces `currentRevision` and Scheme C concurrent writes preserve BOTH files via HEAD.json CAS.
      const conflictReply = MachineMemoryRepoResponseSchema.parse(
        await service.handleRpc(
          {
            action: 'writeFile',
            workspaceId: WORKSPACE_ID,
            memoryId: created.id,
            path: 'SOUL.md',
            content: '# Stale\n',
            expectedRevision: 1,
          },
          OWNER_USER_ID
        )
      );
      expect(conflictReply).toMatchObject({ ok: false, errorCode: 'conflict', revision: 2 });

      await Promise.all([
        service.writeFile(created.id, OWNER_USER_ID, 'a.md', 'alpha\n'),
        service.writeFile(created.id, OWNER_USER_ID, 'b.md', 'beta\n'),
      ]);
      const headAfterConcurrent = JSON.parse(
        drive9Files.get(`/_history/memories/private/${OWNER_USER_ID}/cloud-drive9/HEAD.json`)!
          .content
      ) as { headSha: string; tree: Record<string, string> };
      expect(Object.keys(headAfterConcurrent.tree)).toContain('a.md');
      expect(Object.keys(headAfterConcurrent.tree)).toContain('b.md');
      // Restoring latest snapshot preserves both concurrently written files.
      await service.revertCommit(created.id, OWNER_USER_ID, headAfterConcurrent.headSha);
      expect((await service.readFile(created.id, OWNER_USER_ID, 'a.md')).content).toBe('alpha\n');
      expect((await service.readFile(created.id, OWNER_USER_ID, 'b.md')).content).toBe('beta\n');

      // 5. Large files (>= 50,000 bytes) use Drive9 `/v2/uploads/*` multipart uploads (content + immutable blob).
      const largeMarkdown = `# Big Note\n${'L'.repeat(64_000)}\n`;
      const largeWrite = await service.writeFile(
        created.id,
        OWNER_USER_ID,
        'big.md',
        largeMarkdown
      );
      expect(largeWrite.sizeBytes).toBe(Buffer.byteLength(largeMarkdown, 'utf8'));
      expect((await service.readFile(created.id, OWNER_USER_ID, 'big.md')).content).toBe(
        largeMarkdown
      );
      // Presigned S3 part PUTs must never receive Lody Bearer auth headers.
      expect(presignedAuthHeadersSeen.length).toBeGreaterThan(0);
      expect(presignedAuthHeadersSeen.every((header) => header === undefined)).toBe(true);

      // Failed presigned part upload aborts upload cleanly and redacts query signature from error message.
      failPresignedPut = true;
      const abortedBefore = abortedUploads.length;
      const uploadErr = await expectMemoryErrorCode(
        service.writeFile(created.id, OWNER_USER_ID, 'big-fail.md', 'X'.repeat(64_000)),
        'unavailable'
      );
      expect(uploadErr.message).not.toContain('secret-sig-123');
      expect(abortedUploads.length).toBe(abortedBefore + 1);
      failPresignedPut = false;

      // 6. Toggling visibility moves BOTH content and history between private and shared namespaces.
      const shared = await service.updateRepo(
        { memoryId: created.id, visibility: 'workspace' },
        OWNER_USER_ID
      );
      expect(shared.visibility).toBe('workspace');
      expect(drive9Files.has(`/memories/shared/${OWNER_USER_ID}/cloud-drive9/SOUL.md`)).toBe(true);
      expect(drive9Files.has(`/memories/private/${OWNER_USER_ID}/cloud-drive9/SOUL.md`)).toBe(
        false
      );
      expect(
        drive9Files.has(`/_history/memories/shared/${OWNER_USER_ID}/cloud-drive9/HEAD.json`)
      ).toBe(true);
      expect((await service.listHistory(created.id, OWNER_USER_ID)).length).toBeGreaterThanOrEqual(
        4
      );

      // 7. Search returns only user memory files (history lives under `/_history/...`).
      const hits = await service.search(created.id, OWNER_USER_ID, { query: 'alpha' });
      expect(hits.map((h) => h.path)).toEqual(['a.md']);

      // 8. Deleting cloud repo fails closed if `cloudMemory.deleteRepo` is unavailable, preserving Flock row.
      const noDeleteService = new MemoryRepoService({
        repo,
        workspaceId: WORKSPACE_ID,
        machineId: MACHINE_ID,
        userId: OWNER_USER_ID,
        cloudMemory: createFakeCloudMemoryPort({ omitDeleteRepo: true }).port,
        dataDir,
        logger: silentLogger,
        now: clock,
      });
      await expectMemoryErrorCode(
        noDeleteService.deleteRepo(created.id, OWNER_USER_ID),
        'unavailable'
      );
      expect(await service.getRepoDoc(created.id)).not.toBeNull();

      // With working cloud deleteRepo, both content and history prefixes are removed before Flock row.
      await service.deleteRepo(created.id, OWNER_USER_ID);
      expect(drive9Files.has(`/memories/shared/${OWNER_USER_ID}/cloud-drive9/SOUL.md`)).toBe(false);
      expect(
        drive9Files.has(`/_history/memories/shared/${OWNER_USER_ID}/cloud-drive9/HEAD.json`)
      ).toBe(false);
      expect(await service.getRepoDoc(created.id)).toBeNull();

      // 9. Local -> Cloud -> Local migration guards: excludes `.history/`, rejects missing `MEMORY.md`,
      // blocks stale destination files on round-trip, and rejects Flock cutover on target size mismatch.
      const localDoc = await service.createRepo(
        { id: 'mig-guard', name: 'Mig Guard', storageKind: 'local' },
        OWNER_USER_ID
      );
      await service.writeFile(localDoc.id, OWNER_USER_ID, 'extra.md', 'extra\n');
      const localDir = getMemoryRepoDir(localDoc.id, dataDir);
      await fs.mkdir(path.join(localDir, '.history', 'commits'), { recursive: true });
      await fs.writeFile(path.join(localDir, '.history', 'commits', 'c1.json'), '{"snap":1}');

      corruptHeadSize = true;
      await expectMemoryErrorCode(
        service.migrateStorage(localDoc.id, 'cloud', OWNER_USER_ID),
        'unavailable'
      );
      expect((await service.getRepoDoc(localDoc.id))?.storage.kind).toBe('local');
      corruptHeadSize = false;

      const migrated = await service.migrateStorage(localDoc.id, 'cloud', OWNER_USER_ID);
      expect(migrated.repo.storage).toEqual({ kind: 'cloud' });
      expect(
        drive9Files.has(`/memories/private/${OWNER_USER_ID}/mig-guard/.history/commits/c1.json`)
      ).toBe(false);
      expect(drive9Files.has(`/memories/private/${OWNER_USER_ID}/mig-guard/extra.md`)).toBe(true);

      // Delete `extra.md` on Cloud; migrating back to Local must refuse leftover `extra.md` on disk.
      await service.deleteFile(localDoc.id, OWNER_USER_ID, 'extra.md');
      await expectMemoryErrorCode(
        service.migrateStorage(localDoc.id, 'local', OWNER_USER_ID),
        'conflict'
      );
      expect((await service.getRepoDoc(localDoc.id))?.storage.kind).toBe('cloud');

      // Missing source directory (no MEMORY.md) cannot migrate and switch Flock.
      await service.createRepo(
        { id: 'missing-src', name: 'Missing Src', storageKind: 'local' },
        OWNER_USER_ID
      );
      await fs.rm(getMemoryRepoDir('missing-src', dataDir), { recursive: true, force: true });
      await expectMemoryErrorCode(
        service.migrateStorage('missing-src', 'cloud', OWNER_USER_ID),
        'not_found'
      );
      expect((await service.getRepoDoc('missing-src'))?.storage.kind).toBe('local');

      // Concurrent normal writes are blocked with `conflict` while a repository migration is in flight.
      const gateDoc = await service.createRepo(
        { id: 'mig-write-gate', name: 'Mig Write Gate', storageKind: 'local' },
        OWNER_USER_ID
      );
      let releaseGateWrite!: () => void;
      let gatedOnce = false;
      const gateWriteStarted = new Promise<void>((resolve) => {
        const innerOpen = cloudPort.openRepo.bind(cloudPort);
        cloudPort.openRepo = (ref) => {
          const backend = innerOpen(ref);
          if (ref.memoryId !== gateDoc.id) return backend;
          return {
            ...backend,
            async write(filePath, content, writeOptions, signal) {
              if (!gatedOnce) {
                gatedOnce = true;
                resolve();
                await new Promise<void>((done) => {
                  releaseGateWrite = done;
                });
              }
              return await backend.write(filePath, content, writeOptions, signal);
            },
          };
        };
      });
      const inFlightMigration = service.migrateStorage(gateDoc.id, 'cloud', OWNER_USER_ID);
      await gateWriteStarted;
      await expectMemoryErrorCode(
        service.writeFile(gateDoc.id, OWNER_USER_ID, 'notes.md', 'mid-migration\n'),
        'conflict'
      );
      releaseGateWrite();
      expect((await inFlightMigration).repo.storage).toEqual({ kind: 'cloud' });
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => drive9Server.close(() => resolve())),
        new Promise<void>((resolve) => controlServer.close(() => resolve())),
      ]);
    }
  });
});
