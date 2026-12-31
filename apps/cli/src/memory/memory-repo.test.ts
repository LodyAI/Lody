import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LoroRepo } from 'loro-repo';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  MemoryStorageEntry,
  MemoryStorageReadResult,
  MemoryStorageSearchHit,
  MemoryStorageStat,
  MemoryStorageStatus,
} from '@lody/cloud-api';
import {
  createCloudFsMemoryStoragePort,
  type CloudMemoryRepoBackend,
  type CloudMemoryStoragePort,
} from '@lody/platform';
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
      async listHistory() {
        return [];
      },
      async revertCommit() {
        throw new MemoryRepoError('unavailable', 'Snapshot restore unsupported in stub');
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
      async deleteRepo(ref) {
        filesByRepo.delete(repoKey(ref.workspaceId, ref.scope, ref.ownerUserId, ref.memoryId));
      },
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
  it('resolves repo directories under memories/<workspaceId>/<memoryId> and rejects invalid IDs', async () => {
    const dataDir = await makeTempDir();
    expect(getMemoriesRootDir(dataDir)).toBe(path.join(dataDir, 'memories'));
    expect(getMemoryRepoDir(WORKSPACE_ID, 'team-notes.v1', dataDir)).toBe(
      path.join(dataDir, 'memories', WORKSPACE_ID, 'team-notes.v1')
    );
    expect(getMemoryRepoDir('ws-a', 'memory', dataDir)).not.toBe(
      getMemoryRepoDir('ws-b', 'memory', dataDir)
    );
    expect(() => getMemoryRepoDir('../escape', 'team-notes.v1', dataDir)).toThrow(MemoryRepoError);
    expect(() => getMemoryRepoDir('C:drive', 'team-notes.v1', dataDir)).toThrow(MemoryRepoError);
    expect(() => getMemoryRepoDir(WORKSPACE_ID, '../escape', dataDir)).toThrow(MemoryRepoError);
    expect(() => getMemoryRepoDir(WORKSPACE_ID, 'UpperCase', dataDir)).toThrow(MemoryRepoError);
  });

  it('initializes git with isolated author identity, commits changes, and skips identical writes', async () => {
    const dataDir = await makeTempDir();
    const repoDir = getMemoryRepoDir(WORKSPACE_ID, 'alpha', dataDir);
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
    const repoDir = getMemoryRepoDir(WORKSPACE_ID, 'dirty', dataDir);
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
    const repoDir = getMemoryRepoDir(WORKSPACE_ID, 'concurrent', dataDir);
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

    const repoDir = getMemoryRepoDir(WORKSPACE_ID, 'safe', dataDir);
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
    const repoDir = getMemoryRepoDir(WORKSPACE_ID, 'cas', dataDir);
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
    const repoDir = getMemoryRepoDir(WORKSPACE_ID, 'ops', dataDir);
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
    const repoDir = getMemoryRepoDir(WORKSPACE_ID, 'history', dataDir);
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
    const repoDir = getMemoryRepoDir(WORKSPACE_ID, 'revert', dataDir);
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

    const localDir = getMemoryRepoDir(WORKSPACE_ID, 'portable', dataDir);
    await fs.rm(localDir, { recursive: true, force: true });
    await service.writeFile('portable', OWNER_USER_ID, 'notes/two.md', 'from cloud\n');

    const toLocal = await service.migrateStorage('portable', 'local', OWNER_USER_ID);
    expect(toLocal.migratedFiles).toBe(4);
    expect(toLocal.repo.storage).toEqual({ kind: 'local', machineId: MACHINE_ID });
    expect(toLocal.repo.id).toBe('portable');
    // P0-2: old shared cloud copy must be revoked and removed after Cloud -> Local cutover.
    expect(cloud.filesByRepo.has(`${WORKSPACE_ID}:shared:${OWNER_USER_ID}:portable`)).toBe(false);
    expect(cloud.filesByRepo.has(`${WORKSPACE_ID}:private:${OWNER_USER_ID}:portable`)).toBe(false);

    const restoredGit = await fs.lstat(path.join(localDir, '.git'));
    expect(restoredGit.isDirectory()).toBe(true);
    expect((await service.readFile('portable', OWNER_USER_ID, 'notes/two.md')).content).toBe(
      'from cloud\n'
    );
    const tracked = (await runGitInspect(localDir, ['ls-files'])).split('\n').sort();
    expect(tracked).toEqual(['MEMORY.md', 'SOUL.md', 'notes/one.md', 'notes/two.md']);
  });

  it('rejects workspace mismatches, maps RPC errors/revisions, and isolates bootstrap failures', async () => {
    const dataDir = await makeTempDir();
    const repo = await LoroRepo.create({});
    const cloud = createFakeCloudMemoryPort({
      status: {
        available: true,
        provisioned: true,
        region: 'aws-us-east-1',
        endpoint: 'https://aws-us-east-1.drive9.ai',
      },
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
      cloudStatus: {
        available: true,
        provisioned: true,
        region: 'aws-us-east-1',
        endpoint: 'https://aws-us-east-1.drive9.ai',
      },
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
    if (created.ok) expect(created.repo?.storage).toEqual({ kind: 'cloud' });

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
    expect(written.ok && written.writeResult?.revision).toBe(1);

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
    expect(conflict).toMatchObject({ ok: false, errorCode: 'conflict', revision: 1 });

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
    expect(missing).toMatchObject({ ok: false, errorCode: 'not_found' });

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
    expect(localInfo.ok && localInfo.localPath).toBe(
      path.resolve(getMemoryRepoDir(WORKSPACE_ID, localDoc.id, dataDir))
    );

    const cloudInfo = await service.getRepoInfo(cloudDoc.id, MEMBER_USER_ID);
    expect(cloudInfo.localPath).toBeUndefined();

    const remoteInfo = await service.getRepoInfo('remote-hist', OWNER_USER_ID);
    expect(remoteInfo.localPath).toBeUndefined();

    await expectMemoryErrorCode(service.getRepoInfo(localDoc.id, MEMBER_USER_ID), 'access_denied');
    await expectMemoryErrorCode(service.getRepoInfo('missing-repo', OWNER_USER_ID), 'not_found');

    await service.writeFile(localDoc.id, OWNER_USER_ID, 'notes/doc.md', 'v2\n');
    await expectMemoryErrorCode(
      service.deleteFile(localDoc.id, OWNER_USER_ID, 'notes/doc.md', { expectedRevision: 0 }),
      'conflict'
    );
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
    const initialSha = (historyReply.ok ? historyReply.commits?.[1]?.sha : undefined) ?? '';
    expect(historyReply.ok ? historyReply.commits : []).toHaveLength(2);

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

    const keptDir = getMemoryRepoDir(WORKSPACE_ID, localDoc.id, dataDir);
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
    const removedDir = getMemoryRepoDir(WORKSPACE_ID, removeDoc.id, dataDir);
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
    const symlinkRepoDir = getMemoryRepoDir(WORKSPACE_ID, 'symlink-repo', dataDir);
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

  it('integrates MemoryRepoService with createCloudFsMemoryStoragePort for scope rollback, migration cutover guards, and fail-closed deletion', async () => {
    const drive9Files = new Map<string, { content: string; revision: number; mtime: number }>();
    let corruptTargetContent = false;

    const jsonResp = (status: number, body: unknown, headers?: Record<string, string>) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
      });

    const inMemoryFetch: typeof fetch = async (input, init) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      if (headers.get('authorization') !== 'Bearer cli-token-123') {
        return jsonResp(401, { error: 'unauthorized' });
      }
      if (url.pathname.endsWith('/cloudfs/status')) {
        return jsonResp(200, {
          available: true,
          provisioned: true,
          region: 'aws-us-east-1',
          endpoint: 'https://aws-us-east-1.drive9.ai',
        });
      }
      if (url.pathname.endsWith('/cloudfs/token')) {
        return jsonResp(200, {
          region: 'aws-us-east-1',
          endpoint: 'https://aws-us-east-1.drive9.ai',
          token: 'd9_tok',
          expiresAtMs: Date.now() + 300_000,
        });
      }
      const proxyIdx = url.pathname.indexOf('/cloudfs/proxy');
      if (proxyIdx === -1) return jsonResp(404, { error: 'not found' });
      const suffix = url.pathname.slice(proxyIdx + '/cloudfs/proxy'.length);
      if (!suffix.startsWith('/v1/fs')) return jsonResp(404, { error: 'not found' });
      const rawPath = suffix.slice('/v1/fs'.length) || '/';
      const absPath =
        '/' +
        rawPath
          .split('/')
          .filter(Boolean)
          .map((seg) => decodeURIComponent(seg))
          .join('/');

      if (method === 'HEAD') {
        const file = drive9Files.get(absPath);
        if (!file) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Length': String(Buffer.byteLength(file.content, 'utf8')),
            'X-Dat9-IsDir': 'false',
            'X-Dat9-Mtime': String(file.mtime),
            'X-Dat9-Revision': String(file.revision),
          },
        });
      }
      if (method === 'GET' && url.searchParams.has('list')) {
        const prefix = absPath === '/' ? '/' : `${absPath}/`;
        const seenDirs = new Set<string>();
        const entries: Array<Record<string, unknown>> = [];
        for (const [k, v] of drive9Files.entries()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          const slash = rest.indexOf('/');
          if (slash === -1) {
            entries.push({
              name: rest,
              size: Buffer.byteLength(v.content, 'utf8'),
              isDir: false,
              mtime: v.mtime,
              revision: v.revision,
            });
          } else {
            const dir = rest.slice(0, slash);
            if (!seenDirs.has(dir)) {
              seenDirs.add(dir);
              entries.push({ name: dir, size: 0, isDir: true, mtime: v.mtime });
            }
          }
        }
        return jsonResp(200, { entries, next: '' });
      }
      if (method === 'GET') {
        const file = drive9Files.get(absPath);
        if (!file) return jsonResp(404, { error: 'not found' });
        const body =
          corruptTargetContent && absPath.startsWith('/memories/')
            ? `${file.content}!corrupt`
            : file.content;
        return new Response(body, {
          status: 200,
          headers: { 'X-Dat9-Revision': String(file.revision), 'X-Dat9-Mtime': String(file.mtime) },
        });
      }
      if (method === 'PUT') {
        const body = String(init?.body ?? '');
        const existing = drive9Files.get(absPath);
        const expected = headers.get('x-dat9-expected-revision');
        if (expected !== null && Number(expected) !== (existing?.revision ?? 0)) {
          return jsonResp(409, {
            error: 'revision conflict',
            server_revision: existing?.revision ?? 0,
          });
        }
        const nextRev = (existing?.revision ?? 0) + 1;
        drive9Files.set(absPath, { content: body, revision: nextRev, mtime: 1_700_000_000 });
        return jsonResp(200, { revision: nextRev }, { 'X-Dat9-Revision': String(nextRev) });
      }
      if (method === 'POST' && url.searchParams.has('rename')) {
        const src = headers.get('x-dat9-rename-source') ?? '';
        const srcPrefix = `${src}/`;
        const keys = [...drive9Files.keys()].filter((k) => k === src || k.startsWith(srcPrefix));
        if (keys.length === 0) return jsonResp(404, { error: 'missing source' });
        for (const k of keys) {
          const val = drive9Files.get(k)!;
          drive9Files.delete(k);
          drive9Files.set(`${absPath}${k.slice(src.length)}`, val);
        }
        return jsonResp(200, { ok: true });
      }
      if (method === 'DELETE') {
        const prefix = `${absPath}/`;
        if (url.searchParams.has('recursive')) {
          for (const k of [...drive9Files.keys()]) {
            if (k === absPath || k.startsWith(prefix)) drive9Files.delete(k);
          }
          return new Response(null, { status: 204 });
        }
        if (!drive9Files.has(absPath)) return jsonResp(404, { error: 'not found' });
        drive9Files.delete(absPath);
        return new Response(null, { status: 204 });
      }
      return jsonResp(404, { error: 'unhandled' });
    };

    const dataDir = await makeTempDir();
    const repo = await LoroRepo.create({});
    const clock = makeClock();
    const cloudPort = createCloudFsMemoryStoragePort({
      apiBaseUrl: 'https://cloud.example.test',
      getBearerToken: () => 'cli-token-123',
      fetch: inMemoryFetch,
      now: clock,
      sleep: async () => {},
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

    // 1. Strict RPC cloudStatus returns region + endpoint; create + history + revert work end-to-end.
    const statusReply = MachineMemoryRepoResponseSchema.parse(
      await service.handleRpc({ action: 'cloudStatus', workspaceId: WORKSPACE_ID }, OWNER_USER_ID)
    );
    expect(statusReply).toMatchObject({
      ok: true,
      cloudStatus: { available: true, provisioned: true, region: 'aws-us-east-1' },
    });

    const created = await service.createRepo(
      {
        id: 'cloud-int',
        name: 'Cloud Integration',
        storageKind: 'cloud',
        visibility: 'private',
        initialSoul: '# Soul v1\n',
      },
      OWNER_USER_ID
    );
    await service.writeFile(created.id, OWNER_USER_ID, 'SOUL.md', '# Soul v2\n');
    const history = await service.listHistory(created.id, OWNER_USER_ID);
    expect(history.length).toBeGreaterThanOrEqual(2);
    await service.revertCommit(created.id, OWNER_USER_ID, history[history.length - 1]!.sha, {
      path: 'SOUL.md',
    });
    expect((await service.readFile(created.id, OWNER_USER_ID, 'SOUL.md')).content).toBe(
      '# Soul v1\n'
    );

    // 2. Regression: updateRepo compensates cloud scope move when Flock persistence fails.
    let failSecondFlockOpen = false;
    let flockOpenCalls = 0;
    const flakyRepo = {
      async openFlockDoc(docId: string) {
        flockOpenCalls += 1;
        if (failSecondFlockOpen && flockOpenCalls === 2) {
          throw new Error('flock write failed');
        }
        return await repo.openFlockDoc(docId);
      },
    };
    const flakyFlockService = new MemoryRepoService({
      repo: flakyRepo,
      workspaceId: WORKSPACE_ID,
      machineId: MACHINE_ID,
      userId: OWNER_USER_ID,
      cloudMemory: cloudPort,
      dataDir,
      logger: silentLogger,
      now: clock,
    });
    failSecondFlockOpen = true;
    await expectMemoryErrorCode(
      flakyFlockService.updateRepo(
        { memoryId: created.id, visibility: 'workspace' },
        OWNER_USER_ID
      ),
      'unavailable'
    );
    failSecondFlockOpen = false;
    expect(drive9Files.has(`/memories/private/${OWNER_USER_ID}/cloud-int/SOUL.md`)).toBe(true);
    expect(drive9Files.has(`/memories/shared/${OWNER_USER_ID}/cloud-int/SOUL.md`)).toBe(false);

    // 3. Successful visibility toggle moves both content + history; deleteRepo fails closed without cloudMemory.
    await service.updateRepo({ memoryId: created.id, visibility: 'workspace' }, OWNER_USER_ID);
    expect(drive9Files.has(`/memories/shared/${OWNER_USER_ID}/cloud-int/SOUL.md`)).toBe(true);
    expect(drive9Files.has(`/_history/memories/shared/${OWNER_USER_ID}/cloud-int/HEAD.json`)).toBe(
      true
    );

    const localOnlyService = new MemoryRepoService({
      repo,
      workspaceId: WORKSPACE_ID,
      machineId: MACHINE_ID,
      userId: OWNER_USER_ID,
      cloudMemory: null,
      dataDir,
      logger: silentLogger,
      now: clock,
    });
    await expectMemoryErrorCode(
      localOnlyService.deleteRepo(created.id, OWNER_USER_ID),
      'unavailable'
    );
    expect(await service.getRepoDoc(created.id)).not.toBeNull();

    await service.deleteRepo(created.id, OWNER_USER_ID);
    expect(drive9Files.has(`/memories/shared/${OWNER_USER_ID}/cloud-int/SOUL.md`)).toBe(false);
    expect(await service.getRepoDoc(created.id)).toBeNull();

    // 4. Migration guards: excludes `.history/`, rejects corrupted target size, rejects stale Flock
    //    revision at cutover, blocks concurrent writeFile & updateRepo, rejects leftover round-trip files,
    //    and rejects missing MEMORY.md.
    const localDoc = await service.createRepo(
      { id: 'mig-int', name: 'Mig Int', storageKind: 'local' },
      OWNER_USER_ID
    );
    await service.writeFile(localDoc.id, OWNER_USER_ID, 'extra.md', 'extra\n');
    const localDir = getMemoryRepoDir(WORKSPACE_ID, localDoc.id, dataDir);
    await fs.mkdir(path.join(localDir, '.history', 'commits'), { recursive: true });
    await fs.writeFile(path.join(localDir, '.history', 'commits', 'c1.json'), '{"snap":1}');

    corruptTargetContent = true;
    await expectMemoryErrorCode(
      service.migrateStorage(localDoc.id, 'cloud', OWNER_USER_ID),
      'unavailable'
    );
    corruptTargetContent = false;

    // Gate first cloud write to test (a) activeControlOps blocking writeFile + updateRepo, and
    // (b) stale Flock revision rejection at cutover.
    let releaseWrite!: () => void;
    let gatedOnce = false;
    const writeStarted = new Promise<void>((resolve) => {
      const origOpen = cloudPort.openRepo.bind(cloudPort);
      cloudPort.openRepo = (ref) => {
        const backend = origOpen(ref);
        if (ref.memoryId !== localDoc.id) return backend;
        const gateOnce = async () => {
          if (!gatedOnce) {
            gatedOnce = true;
            resolve();
            await new Promise<void>((done) => {
              releaseWrite = done;
            });
          }
        };
        return {
          ...backend,
          async write(p, c, opts, sig) {
            await gateOnce();
            return await backend.write(p, c, opts, sig);
          },
          ...(backend.writeBatch
            ? {
                async writeBatch(items, opts, sig) {
                  await gateOnce();
                  return await backend.writeBatch!(items, opts, sig);
                },
              }
            : {}),
        };
      };
    });
    const staleMig = service.migrateStorage(localDoc.id, 'cloud', OWNER_USER_ID);
    await writeStarted;
    await expectMemoryErrorCode(
      service.writeFile(localDoc.id, OWNER_USER_ID, 'notes.md', 'blocked\n'),
      'conflict'
    );
    await expectMemoryErrorCode(
      service.updateRepo({ memoryId: localDoc.id, name: 'Blocked Rename' }, OWNER_USER_ID),
      'conflict'
    );
    // Simulate concurrent Flock revision bump from another machine while migration is in flight.
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(WORKSPACE_ID));
    const bumped = createMemoryRepoDoc({
      ...localDoc,
      name: 'Bumped',
      revision: localDoc.revision + 1,
    });
    writeMemoryRepoToFlock(handle.flock, bumped);
    releaseWrite();
    await expectMemoryErrorCode(staleMig, 'conflict');
    expect((await service.getRepoDoc(localDoc.id))?.storage.kind).toBe('local');

    // Clean migration succeeds, excludes `.history/`, and round-trip refuses leftover `extra.md`.
    const migrated = await service.migrateStorage(localDoc.id, 'cloud', OWNER_USER_ID);
    expect(migrated.repo.storage).toEqual({ kind: 'cloud' });
    expect(
      drive9Files.has(`/memories/private/${OWNER_USER_ID}/mig-int/.history/commits/c1.json`)
    ).toBe(false);
    await service.deleteFile(localDoc.id, OWNER_USER_ID, 'extra.md');
    await expectMemoryErrorCode(
      service.migrateStorage(localDoc.id, 'local', OWNER_USER_ID),
      'conflict'
    );

    // P0-1: two workspaces with identical Chinese repo names isolate local directories cleanly.
    const otherRepo = await LoroRepo.create({});
    const otherService = new MemoryRepoService({
      repo: otherRepo,
      workspaceId: 'ws-memory-other' as WorkspaceId,
      machineId: MACHINE_ID,
      userId: OWNER_USER_ID,
      cloudMemory: cloudPort,
      dataDir,
      logger: silentLogger,
      now: clock,
    });
    const cnA = await service.createRepo({ name: '个人记忆', storageKind: 'local' }, OWNER_USER_ID);
    const cnB = await otherService.createRepo(
      { name: '项目记忆', storageKind: 'local' },
      OWNER_USER_ID
    );
    expect(cnA.id).toBe('memory');
    expect(cnB.id).toBe('memory');
    await service.writeFile(cnA.id, OWNER_USER_ID, 'secret.md', 'ws-A-only\n', {
      tags: ['private'],
      description: '工作区A私有记录',
    });
    await otherService.writeFile(cnB.id, OWNER_USER_ID, 'secret.md', 'ws-B-only\n');
    expect((await service.readFile(cnA.id, OWNER_USER_ID, 'secret.md')).content).toBe(
      'ws-A-only\n'
    );
    expect((await otherService.readFile(cnB.id, OWNER_USER_ID, 'secret.md')).content).toBe(
      'ws-B-only\n'
    );

    // P1-3: Local -> Cloud -> Local preserves tags & Chinese description losslessly.
    await service.migrateStorage(cnA.id, 'cloud', OWNER_USER_ID);
    const cnACloudRead = await service.readFile(cnA.id, OWNER_USER_ID, 'secret.md');
    expect(cnACloudRead.tags).toEqual(['private']);
    expect(cnACloudRead.description).toBe('工作区A私有记录');
    await fs.rm(getMemoryRepoDir(WORKSPACE_ID, cnA.id, dataDir), { recursive: true, force: true });
    await service.migrateStorage(cnA.id, 'local', OWNER_USER_ID);
    const cnALocalRead = await service.readFile(cnA.id, OWNER_USER_ID, 'secret.md');
    expect(cnALocalRead.tags).toEqual(['private']);
    expect(cnALocalRead.description).toBe('工作区A私有记录');
    expect(drive9Files.has(`/memories/private/${OWNER_USER_ID}/${cnA.id}/secret.md`)).toBe(false);

    // Missing source directory (no MEMORY.md) cannot migrate.
    await service.createRepo(
      { id: 'missing-src', name: 'Missing Src', storageKind: 'local' },
      OWNER_USER_ID
    );
    await fs.rm(getMemoryRepoDir(WORKSPACE_ID, 'missing-src', dataDir), {
      recursive: true,
      force: true,
    });
    await expectMemoryErrorCode(
      service.migrateStorage('missing-src', 'cloud', OWNER_USER_ID),
      'not_found'
    );
  });
});
