import { describe, expect, it, vi } from 'vitest';
import {
  MEMORY_FILE_MAX_BYTES,
  MEMORY_INDEX_FILE,
  createMemoryRepoDoc,
  type WorkspaceId,
} from '@lody/shared';
import type { CloudMemoryRepoBackend } from '../src/cloud-port';
import { executeMemoryContentAction, normalizeMemoryError } from '../src/memory/memory-actions';

const WORKSPACE_ID = 'ws-actions-unit' as WorkspaceId;

function makeStubBackend(overrides?: Partial<CloudMemoryRepoBackend>): CloudMemoryRepoBackend {
  return {
    stat: vi.fn(async () => null),
    list: vi.fn(async () => []),
    read: vi.fn(async (p) => ({
      path: p,
      content: 'ok',
      sizeBytes: 2,
      revision: 1,
      updatedAt: 1,
    })),
    write: vi.fn(async (p) => ({
      path: p,
      sizeBytes: 2,
      revision: 1,
      updatedAt: 1,
      changed: true,
    })),
    move: vi.fn(async (_f, t) => ({
      path: t,
      sizeBytes: 2,
      revision: 2,
      updatedAt: 1,
      changed: true,
    })),
    delete: vi.fn(async () => ({ deleted: true })),
    search: vi.fn(async () => []),
    listHistory: vi.fn(async () => []),
    revertCommit: vi.fn(async () => ({ restoredFiles: 1 })),
    ...overrides,
  };
}

describe('executeMemoryContentAction', () => {
  it('enforces isMemoryRepoAccessibleToUser on archived and foreign private repos before touching backend', async () => {
    const foreignPrivate = createMemoryRepoDoc({
      id: 'alice-private',
      name: 'Alice Private',
      ownerUserId: 'alice',
      visibility: 'private',
      storage: { kind: 'cloud' },
    });
    const archivedOwned = createMemoryRepoDoc({
      id: 'bob-archived',
      name: 'Bob Archived',
      ownerUserId: 'bob',
      visibility: 'private',
      isArchived: true,
      storage: { kind: 'cloud' },
    });
    const repos = new Map([
      [foreignPrivate.id, foreignPrivate],
      [archivedOwned.id, archivedOwned],
    ]);
    const backend = makeStubBackend();

    const readForeign = await executeMemoryContentAction(
      { action: 'readFile', workspaceId: WORKSPACE_ID, memoryId: 'alice-private', path: 'SOUL.md' },
      {
        requesterUserId: 'bob',
        getCloudStatus: async () => ({ available: true, provisioned: true }),
        getRepoDoc: (id) => repos.get(id) ?? null,
        listAccessibleRepos: () => [...repos.values()],
        resolveBackend: () => backend,
      }
    );
    expect(readForeign).toMatchObject({ ok: false, errorCode: 'access_denied' });

    const writeArchived = await executeMemoryContentAction(
      {
        action: 'writeFile',
        workspaceId: WORKSPACE_ID,
        memoryId: 'bob-archived',
        path: 'notes.md',
        content: 'blocked',
      },
      {
        requesterUserId: 'bob',
        getCloudStatus: async () => ({ available: true, provisioned: true }),
        getRepoDoc: (id) => repos.get(id) ?? null,
        listAccessibleRepos: () => [...repos.values()],
        resolveBackend: () => backend,
      }
    );
    expect(writeArchived).toMatchObject({ ok: false, errorCode: 'access_denied' });
    expect(backend.read).not.toHaveBeenCalled();
    expect(backend.write).not.toHaveBeenCalled();
  });

  it('protects MEMORY.md, enforces MEMORY_FILE_MAX_BYTES, and deterministically sorts searchAll', async () => {
    const sharedA = createMemoryRepoDoc({
      id: 'repo-a',
      name: 'Repo A',
      ownerUserId: 'alice',
      visibility: 'workspace',
      storage: { kind: 'cloud' },
    });
    const sharedB = createMemoryRepoDoc({
      id: 'repo-b',
      name: 'Repo B',
      ownerUserId: 'alice',
      visibility: 'workspace',
      storage: { kind: 'cloud' },
    });
    const foreignPrivate = createMemoryRepoDoc({
      id: 'repo-secret',
      name: 'Secret',
      ownerUserId: 'alice',
      visibility: 'private',
      storage: { kind: 'cloud' },
    });

    const backendById = new Map<string, CloudMemoryRepoBackend>([
      [
        'repo-a',
        makeStubBackend({
          search: async () => [{ path: 'z.md', line: 5, snippet: 'hit', score: 10 }],
        }),
      ],
      [
        'repo-b',
        makeStubBackend({
          search: async () => [
            { path: 'a.md', line: 2, snippet: 'hit', score: 10 },
            { path: 'top.md', line: 1, snippet: 'best', score: 20 },
          ],
        }),
      ],
      [
        'repo-secret',
        makeStubBackend({
          search: async () => [{ path: 'secret.md', line: 1, snippet: 'leak', score: 99 }],
        }),
      ],
    ]);

    const deps = {
      requesterUserId: 'bob',
      getCloudStatus: async () => ({ available: true, provisioned: true }),
      getRepoDoc: (id: string) =>
        [sharedA, sharedB, foreignPrivate].find((r) => r.id === id) ?? null,
      listAccessibleRepos: () => [sharedA, sharedB, foreignPrivate],
      resolveBackend: (repo: { id: string }) => backendById.get(repo.id) ?? null,
    };

    expect(
      await executeMemoryContentAction(
        {
          action: 'deleteFile',
          workspaceId: WORKSPACE_ID,
          memoryId: 'repo-a',
          path: MEMORY_INDEX_FILE,
        },
        deps
      )
    ).toMatchObject({ ok: false, errorCode: 'invalid_path' });

    expect(
      await executeMemoryContentAction(
        {
          action: 'writeFile',
          workspaceId: WORKSPACE_ID,
          memoryId: 'repo-a',
          path: 'huge.md',
          content: 'x'.repeat(MEMORY_FILE_MAX_BYTES + 1),
        },
        deps
      )
    ).toMatchObject({ ok: false, errorCode: 'payload_too_large' });

    const searched = await executeMemoryContentAction(
      { action: 'searchAll', workspaceId: WORKSPACE_ID, query: 'hit' },
      deps
    );
    expect(searched.ok).toBe(true);
    if (searched.ok) {
      expect(searched.hits?.map((h) => `${h.memoryId}:${h.path}`)).toEqual([
        'repo-b:top.md',
        'repo-a:z.md',
        'repo-b:a.md',
      ]);
    }
  });

  it('normalizes HTTP statuses and preserves zero currentRevision on conflicts', () => {
    expect(normalizeMemoryError({ status: 409, currentRevision: 0, message: 'exists' })).toEqual({
      code: 'conflict',
      message: 'exists',
      currentRevision: 0,
    });
    expect(normalizeMemoryError({ statusCode: 413, message: 'too large' })).toEqual({
      code: 'payload_too_large',
      message: 'too large',
    });
  });
});
