import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createStreamsReadHost } from './streams-v3-read';
import { CodeCollabV3Reader } from './v3-reader';
import {
  createEd25519CodeCollabV3ReadProofSigner,
  createPlainStreamsCodeCollabV3Transport,
  type LoroStreamsRpcRequest,
} from '@lody/loro-streams-rpc';
import {
  LoroStreamsMachineRpcClient,
  LoroStreamsMachineRpcServer,
  type LoroJsonLiveBatchHandler,
  type LoroStreamsJsonStreamClient,
} from '@lody/loro-streams-rpc';
import {
  CodeCollabOpenDiffManifestResponseSchema,
  encodeSessionFilePath,
  type CodeCollabV2FileIndexState,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import * as processCommands from '@lody/shared/node/process';
import { getDefaultLogger } from '../../utils/logger';
import { chmod, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  collectPublishedSharedStates,
  digestText,
  entryPaths,
  execFileAsync,
  gitCommitAll,
  gitText,
  initGitRepoWithCommit,
  makeResolver,
  plainSnapshotText,
  registerCodeCollabSeedCleanup,
  SESSION_ID,
  withWorkspace,
} from '../../../tests/code-collab-v2-service-helpers';
import { CodeCollabV2DiffStore } from './code-collab-v2-diff-store';
import {
  CodeCollabV2Service,
  type CodeCollabV2FileIndexPublication,
  type CodeCollabV2WorkspaceResolver,
} from './code-collab-v2-service';
import { batchReadGitBaseBlobs } from './git-batch-reader';

function makeTransport() {
  const receivers = new Map<string, LoroJsonLiveBatchHandler>();
  const streamClient: LoroStreamsJsonStreamClient = {
    ensureJsonStream: async () => undefined,
    appendJson: async (streamId, value) => {
      const receive = receivers.get(streamId);
      if (!receive) throw new Error(`Synthetic stream ${streamId} has no receiver`);
      await receive({ messages: [JSON.parse(JSON.stringify(value))], upToDate: true });
      return 'synthetic-offset';
    },
    readJsonLive: (streamId, _state, receive, options) =>
      new Promise<void>((resolve) => {
        if (options?.signal?.aborted) return resolve();
        receivers.set(streamId, receive);
        options?.signal?.addEventListener(
          'abort',
          () => {
            receivers.delete(streamId);
            resolve();
          },
          { once: true }
        );
      }),
  };

  return streamClient;
}
registerCodeCollabSeedCleanup();
describe('CodeCollabV2Service openAllChangesDiff', () => {
  it('isolates a failed Git comparison to its file and recovers on the next read', async () => {
    await withWorkspace(async (workspaceRoot) => {
      await initGitRepoWithCommit(workspaceRoot);
      await execFileAsync('git', ['config', 'core.filemode', 'true'], { cwd: workspaceRoot });
      const modePath = path.join(workspaceRoot, 'mode.txt');
      await writeFile(modePath, 'same\n');
      await chmod(modePath, 0o644);
      await writeFile(path.join(workspaceRoot, 'healthy.txt'), 'before\n');
      await gitCommitAll(workspaceRoot, 'base');
      await chmod(modePath, 0o755);
      await writeFile(path.join(workspaceRoot, 'healthy.txt'), 'after\n');
      const run = processCommands.runCommandTextLegacy;
      const failure = vi
        .spyOn(processCommands, 'runCommandTextLegacy')
        .mockImplementation((request, options) =>
          request.command === 'git' && request.args?.includes('--raw')
            ? Promise.reject(new Error('Synthetic Git comparison failure'))
            : run(request, options)
        );
      const service = new CodeCollabV2Service({
        readOnly: true,
        resolveWorkspace: makeResolver(workspaceRoot),
      });
      try {
        const batch = await service.openAllChangesDiff({ sessionId: SESSION_ID });
        expect(batch).toMatchObject({ status: 'ok', truncated: true });
        if (batch.status !== 'ok') throw new Error('Expected a partial Git batch.');
        expect(batch.entries.find((entry) => entry.path === 'mode.txt')?.status).toBe('deferred');
        expect(batch.entries.find((entry) => entry.path === 'healthy.txt')?.status).toBe('ok');
        expect(
          await service.openCurrentDiff({ sessionId: SESSION_ID, path: 'mode.txt' })
        ).toMatchObject({ status: 'unavailable', reason: 'transient_io' });
        const manifest = await service.openDiffManifest({ sessionId: SESSION_ID });
        if (manifest.status !== 'ok') throw new Error('Expected a partial Git manifest.');
        expect(manifest.entries.find((entry) => entry.path === 'mode.txt')).toMatchObject({
          status: 'unavailable',
          error: { code: 'transient_io' },
        });
        expect(manifest.entries.find((entry) => entry.path === 'healthy.txt')?.status).toBe('ok');

        failure.mockRestore();
        const recovered = await service.openAllChangesDiff({ sessionId: SESSION_ID });
        expect(recovered).toMatchObject({ status: 'ok', truncated: false });
        if (recovered.status !== 'ok') throw new Error('Expected a recovered Git batch.');
        expect(recovered.entries.map((entry) => entry.status)).toEqual(['ok', 'ok']);
        expect(
          await service.openCurrentDiff({ sessionId: SESSION_ID, path: 'mode.txt' })
        ).toMatchObject({ status: 'ok' });
        const recoveredManifest = await service.openDiffManifest({ sessionId: SESSION_ID });
        if (recoveredManifest.status !== 'ok') throw new Error('Expected a recovered manifest.');
        expect(recoveredManifest.entries.map((entry) => entry.status)).toEqual(['ok', 'ok']);
      } finally {
        failure.mockRestore();
        await service.dispose();
      }
    });
  });

  it('prioritizes the focused non-Git diff and defers other files when the snapshot budget is exhausted', async () => {
    await withWorkspace(async (workspaceRoot) => {
      const paths = ['focus.txt', 'later-b.txt', 'later-c.txt'];
      for (const workspacePath of paths) {
        await writeFile(path.join(workspaceRoot, workspacePath), `${workspacePath[0]}x\n`);
      }
      const diffStore = new CodeCollabV2DiffStore('workspace-v2', {
        dbPath: path.join(workspaceRoot, 'diff-store.sqlite3'),
      });
      try {
        const nowMs = Date.now();
        await diffStore.recordTurnDiffs({
          workspaceRoot,
          ownerSessionId: SESSION_ID,
          turnId: 'turn-cache-bound',
          capturedAtMs: nowMs,
          recordedAtMs: nowMs,
          events: paths.map((workspacePath) => ({
            path: path.join(workspaceRoot, workspacePath),
            oldText: `${workspacePath[0]}\n`,
            newText: `${workspacePath[0]}x\n`,
          })),
        });
        const service = new CodeCollabV2Service({
          resolveWorkspace: makeResolver(workspaceRoot),
          diffStore,
          allChangesSnapshotCacheMaxRawBytes: 5,
          allChangesDiffLimits: {
            perFileMaxRawBytes: 1024,
            perFileMaxCompressedBytes: 1024,
            responseBudgetCompressedBytes: 1024,
          },
        });

        const result = await service.openAllChangesDiff({
          sessionId: SESSION_ID,
          focusPath: 'focus.txt',
        });

        expect(result.status).toBe('ok');
        if (result.status !== 'ok') return;
        const byPath = new Map(result.entries.map((entry) => [entry.path, entry]));
        expect(byPath.get('focus.txt')?.status).toBe('ok');
        expect(byPath.get('later-b.txt')?.status).toBe('deferred');
        expect(byPath.get('later-c.txt')?.status).toBe('deferred');
        expect(result.truncated).toBe(true);
      } finally {
        await diffStore.close();
      }
    });
  });

  it('returns every changed file inline in one batch (modified, untracked, deleted)', async () => {
    await withWorkspace(async (workspaceRoot) => {
      await initGitRepoWithCommit(workspaceRoot);
      await writeFile(path.join(workspaceRoot, 'tracked.txt'), 'one\n');
      await writeFile(path.join(workspaceRoot, 'gone.txt'), 'bye\n');
      await gitCommitAll(workspaceRoot, 'init');

      await writeFile(path.join(workspaceRoot, 'tracked.txt'), 'one\ntwo\n');
      await writeFile(path.join(workspaceRoot, 'untracked.txt'), 'new\n');
      await rm(path.join(workspaceRoot, 'gone.txt'));

      const service = new CodeCollabV2Service({ resolveWorkspace: makeResolver(workspaceRoot) });
      const result = await service.openAllChangesDiff({ sessionId: SESSION_ID });

      expect(result.status).toBe('ok');
      if (result.status !== 'ok') return;
      expect(typeof result.base).toBe('string');
      expect(result.base.length).toBeGreaterThan(0);
      expect(result.truncated).toBe(false);

      const manifest = await service.openDiffManifest({ sessionId: SESSION_ID });
      expect(manifest.status).toBe('ok');
      if (manifest.status !== 'ok') throw new Error('Expected manifest.');
      expect(manifest.entries.map((entry) => entry.path).toSorted()).toEqual([
        'gone.txt',
        'tracked.txt',
        'untracked.txt',
      ]);
      expect(manifest.entries.find((entry) => entry.path === 'gone.txt')).toMatchObject({
        status: 'ok',
        base: { key: expect.any(String) },
        head: null,
      });
      const single = await service.openDiffManifest({ sessionId: SESSION_ID, path: 'gone.txt' });
      expect(single).toMatchObject({ status: 'ok', entries: [{ status: 'ok', head: null }] });
      const byPath = new Map(result.entries.map((entry) => [entry.path, entry]));

      const modified = byPath.get('tracked.txt');
      expect(modified?.status).toBe('ok');
      if (modified?.status === 'ok') {
        expect(modified.add).toBe(1);
        expect(modified.del).toBe(0);
        expect(plainSnapshotText(modified.oldSnapshot)).toBe('one\n');
        expect(plainSnapshotText(modified.newSnapshot)).toBe('one\ntwo\n');
      }

      const untracked = byPath.get('untracked.txt');
      expect(untracked?.status).toBe('ok');
      if (untracked?.status === 'ok') {
        expect(untracked.oldSnapshot.kind).toBe('missing');
        expect(plainSnapshotText(untracked.newSnapshot)).toBe('new\n');
      }

      const deleted = byPath.get('gone.txt');
      expect(deleted?.status).toBe('ok');
      if (deleted?.status === 'ok') {
        expect(plainSnapshotText(deleted.oldSnapshot)).toBe('bye\n');
        expect(deleted.newSnapshot.kind).toBe('missing');
      }
    });
  });

  it('marks files that exceed the per-file budget as deferred (still carrying line stats)', async () => {
    await withWorkspace(async (workspaceRoot) => {
      await initGitRepoWithCommit(workspaceRoot);
      await writeFile(path.join(workspaceRoot, 'tracked.txt'), 'one\n');
      await gitCommitAll(workspaceRoot, 'init');
      await writeFile(path.join(workspaceRoot, 'tracked.txt'), 'one\ntwo\n');

      const service = new CodeCollabV2Service({
        resolveWorkspace: makeResolver(workspaceRoot),
        allChangesDiffLimits: {
          perFileMaxRawBytes: 1,
          perFileMaxCompressedBytes: 1,
          responseBudgetCompressedBytes: 1,
        },
      });
      const result = await service.openAllChangesDiff({ sessionId: SESSION_ID });

      expect(result.status).toBe('ok');
      if (result.status !== 'ok') return;
      expect(result.truncated).toBe(true);
      const entry = result.entries.find((candidate) => candidate.path === 'tracked.txt');
      expect(entry?.status).toBe('deferred');
      expect(entry?.add).toBe(1);
      expect(entry?.del).toBe(0);
    });
  });
});

describe('Project group extra-root files', () => {
  it('opens, saves, indexes and reconstructs turn diffs independently of main', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'code-collab-roots-'));
    const main = path.join(base, 'main');
    const extra = path.join(base, 'extra');
    await mkdir(main);
    await mkdir(extra);
    await writeFile(path.join(main, 'a.txt'), 'main');
    await writeFile(path.join(extra, 'a.txt'), 'old');
    const rootId = 'member:docs';
    const key = encodeSessionFilePath({ rootId, relativePath: 'a.txt' });
    const store = new CodeCollabV2DiffStore('roots' as never, {
      dbPath: path.join(base, 'diff.sqlite3'),
    });
    const publications: CodeCollabV2FileIndexState[] = [];
    const stats: CodeCollabV2FileIndexPublication[] = [];
    const roots = [
      { id: 'main', absolutePath: main },
      { id: rootId, absolutePath: extra },
    ];
    const watchedRoots = new Map<string, string>();
    const service = new CodeCollabV2Service({
      workspaceWatchCoordinator: {
        subscribe: async ({ ownerSessionId, workspaceRoot }) => {
          watchedRoots.set(ownerSessionId, workspaceRoot);
          return {
            canonicalRoot: workspaceRoot,
            release: () => {
              watchedRoots.delete(ownerSessionId);
            },
          };
        },
      },
      resolveWorkspace: async (_, options) => {
        const root = roots.find((candidate) => candidate.id === (options?.rootId ?? 'main'));
        return root
          ? {
              ok: true,
              ownerSessionId: SESSION_ID,
              workspaceRoot: root.absolutePath,
              fileRoots: roots,
            }
          : { ok: false, code: 'permission_denied', message: 'unknown root' };
      },
      diffStore: store,
      publishFileIndex: async (state) => {
        publications.push(state.fileIndex);
        stats.push(state);
      },
    });
    try {
      const opened = await service.openText({ sessionId: SESSION_ID, rootId, path: 'a.txt' });
      expect(opened.text).toMatchObject({ text: 'old' });
      const saved = await service.saveText({
        sessionId: SESSION_ID,
        rootId,
        path: 'a.txt',
        requestedByUserId: 'u',
        baseDigest: opened.digest,
        text: { encoding: 'plain', text: 'new', rawBytes: 3 },
      });
      expect(saved.status).toBe('ok');
      expect(await readFile(path.join(extra, 'a.txt'), 'utf8')).toBe('new');
      expect(await readFile(path.join(main, 'a.txt'), 'utf8')).toBe('main');
      await store.recordTurnDiffs({
        workspaceRoot: main,
        fileRoots: roots,
        ownerSessionId: SESSION_ID,
        turnId: 'turn',
        events: [{ path: path.join(extra, 'a.txt'), oldText: 'old', newText: 'new' }],
      });
      await service.refreshSharedState({ sessionId: SESSION_ID });
      await service.refreshSharedStateAfterTurn({ sessionId: SESSION_ID });
      expect(stats.at(-1)).toMatchObject({
        allChangesDiffStats: { files: 1, allChange: { add: 1, del: 1 } },
        memberDiffStats: { docs: { files: 1, allChange: { add: 1, del: 1 } } },
        persistAllChangesDiffStats: true,
      });
      expect(new Set(watchedRoots.values())).toEqual(new Set([main, extra]));
      const index = publications.at(-1)!;
      expect(index).toHaveProperty('a.txt');
      expect(index[key]).toBeDefined();
      expect(
        (await service.getFileIndex({ sessionId: SESSION_ID, rootId })).fileIndex['a.txt']
      ).toBeDefined();
      expect(
        await service.openTurnDiff({ sessionId: SESSION_ID, rootId, path: 'a.txt', turnId: 'turn' })
      ).toMatchObject({ status: 'ok' });
      const manifest = await service.openDiffManifest({ sessionId: SESSION_ID, turnId: 'turn' });
      expect(manifest).toMatchObject({
        status: 'ok',
        entries: [
          { path: key, base: { key: digestText('old') }, head: { key: digestText('new') } },
        ],
      });
      const reader = new CodeCollabV3Reader({
        now: () => 1000,
        resolveWorkspace: makeResolver(extra),
        diffStore: store,
      });
      try {
        const route = {
          sessionId: SESSION_ID,
          rootId,
          hostInstance: reader.local.hostInstance,
          capabilityGeneration: 1,
        };
        const target = { ownerSessionId: SESSION_ID, workspaceRoot: extra };
        const source = { kind: 'turn', turnId: 'turn' };
        const detail = await reader.run(
          'code-collab/v3-diff',
          { ...route, source, path: 'a.txt' },
          'local',
          target
        );
        if (detail.status !== 'ok' || !('details' in detail))
          throw new Error('expected turn details ' + JSON.stringify(detail));
        const { base: before, head: after } = detail.details[0]!;
        const reads = [before!, after!].map((side) => ({
          handle: side.handle,
          offset: 0,
          length: side.rawBytes,
        }));
        const batch = await reader.run(
          'code-collab/v3-diff-read',
          { ...route, comparisonId: detail.comparisonId, reads },
          'local',
          target
        );
        if (batch.status !== 'ok' || !('results' in batch)) throw new Error('expected turn bytes');
        expect(
          batch.results.map((item) => Buffer.from(item.blocks![0]!.data, 'base64').toString())
        ).toEqual(['old', 'new']);
        expect(
          await reader.run(
            'code-collab/v3-diff-read',
            { ...route, rootId: 'main', comparisonId: detail.comparisonId, reads },
            'local',
            target
          )
        ).toMatchObject({ code: 'permission_denied' });
      } finally {
        reader.dispose();
      }
      const allChanges = await service.openDiffManifest({ sessionId: SESSION_ID });
      expect(allChanges).toMatchObject({
        status: 'ok',
        entries: [
          { path: key, base: { key: digestText('old') }, head: { key: digestText('new') } },
        ],
      });
      const page = await service.readBlob({
        sessionId: SESSION_ID,
        rootId,
        key: digestText('new'),
        offset: 0,
        length: 10,
      });
      expect(gunzipSync(Buffer.from(page.data, 'base64')).toString()).toBe('new');
      await expect(
        service.openText({ sessionId: SESSION_ID, rootId: 'member:unknown', path: 'a.txt' })
      ).rejects.toThrow();
    } finally {
      service.dispose();
      expect(watchedRoots.size).toBe(0);
      await store.close();
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe('Cross-root manifest bases', () => {
  it('pins and reads each Git root independently, including a focused extra root', async () => {
    await withWorkspace(async (main) =>
      withWorkspace(async (extra) => {
        for (const [root, text] of [
          [main, 'main old\n'],
          [extra, 'extra old\n'],
        ] as const) {
          await initGitRepoWithCommit(root);
          await writeFile(path.join(root, 'a.txt'), text);
          await gitCommitAll(root, 'base');
          await writeFile(path.join(root, 'a.txt'), text.replace('old', 'new'));
        }
        const rootId = 'member:docs';
        const key = encodeSessionFilePath({ rootId, relativePath: 'a.txt' });
        const roots = [
          { id: 'main', absolutePath: main },
          { id: rootId, absolutePath: extra },
        ];
        const service = new CodeCollabV2Service({
          resolveWorkspace: async (_, options) => ({
            ok: true,
            ownerSessionId: SESSION_ID,
            workspaceRoot: options?.rootId === rootId ? extra : main,
            fileRoots: roots,
          }),
          readOnly: true,
        });
        try {
          const first = await service.openDiffManifest({
            sessionId: SESSION_ID,
            focusPath: key,
            limit: 1,
          });
          if (first.status !== 'ok' || !first.nextCursor || !first.entries[0]?.base)
            throw new Error('Expected a cross-root page.');
          expect(first.entries[0].path).toBe(key);
          const extraPage = await service.readBlob({
            sessionId: SESSION_ID,
            rootId,
            key: first.entries[0].base.key,
            offset: 0,
            length: 100,
          });
          expect(gunzipSync(Buffer.from(extraPage.data, 'base64')).toString()).toBe('extra old\n');
          const second = await service.openDiffManifest({
            sessionId: SESSION_ID,
            focusPath: key,
            limit: 1,
            cursor: first.nextCursor,
          });
          expect(second).toMatchObject({
            status: 'ok',
            entries: [{ path: 'a.txt' }],
            nextCursor: null,
          });
          await gitCommitAll(extra, 'advance extra base');
          await expect(
            service.openDiffManifest({
              sessionId: SESSION_ID,
              focusPath: key,
              limit: 1,
              cursor: first.nextCursor,
            })
          ).rejects.toMatchObject({ code: 'stale' });
        } finally {
          service.dispose();
        }
      })
    );
  });
});

describe('CodeCollabV2Service All Changes scope', () => {
  it('separates branch-cumulative and uncommitted changes and uses HEAD as the uncommitted base', async () => {
    await withWorkspace(async (workspaceRoot) => {
      await initGitRepoWithCommit(workspaceRoot);
      await writeFile(path.join(workspaceRoot, 'base.txt'), 'base\n');
      await writeFile(path.join(workspaceRoot, 'gone.txt'), 'bye\n');
      await gitCommitAll(workspaceRoot, 'init');
      const baseCommit = await gitText(workspaceRoot, 'rev-parse', 'HEAD');

      await gitText(workspaceRoot, 'checkout', '-b', 'feature');
      await writeFile(path.join(workspaceRoot, 'committed.txt'), 'committed\n');
      await writeFile(path.join(workspaceRoot, 'modified.txt'), 'one\n');
      await gitCommitAll(workspaceRoot, 'feature work');
      const head = await gitText(workspaceRoot, 'rev-parse', 'HEAD');

      await writeFile(path.join(workspaceRoot, 'modified.txt'), 'one\ntwo\n');
      await writeFile(path.join(workspaceRoot, 'staged.txt'), 'staged\n');
      await execFileAsync('git', ['add', 'staged.txt'], { cwd: workspaceRoot });
      await writeFile(path.join(workspaceRoot, 'untracked.txt'), 'untracked\n');
      await rm(path.join(workspaceRoot, 'gone.txt'));

      const service = new CodeCollabV2Service({ resolveWorkspace: makeResolver(workspaceRoot) });
      try {
        const branch = await service.openAllChangesDiff({
          sessionId: SESSION_ID,
          scope: 'branch',
        });
        expect(branch).toMatchObject({ status: 'ok', base: baseCommit });
        expect(entryPaths(branch)).toEqual([
          'committed.txt',
          'gone.txt',
          'modified.txt',
          'staged.txt',
          'untracked.txt',
        ]);

        const uncommitted = await service.openAllChangesDiff({
          sessionId: SESSION_ID,
          scope: 'uncommitted',
        });
        expect(uncommitted).toMatchObject({ status: 'ok', base: head });
        expect(entryPaths(uncommitted)).toEqual([
          'gone.txt',
          'modified.txt',
          'staged.txt',
          'untracked.txt',
        ]);

        await gitCommitAll(workspaceRoot, 'commit worktree');
        const afterCommit = await service.openAllChangesDiff({
          sessionId: SESSION_ID,
          scope: 'uncommitted',
        });
        expect(entryPaths(afterCommit)).toEqual([]);
        const afterBranch = await service.openAllChangesDiff({
          sessionId: SESSION_ID,
          scope: 'branch',
        });
        expect(entryPaths(afterBranch)).toContain('committed.txt');
        expect(
          await service.openCurrentDiff({
            sessionId: SESSION_ID,
            path: 'committed.txt',
            scope: 'uncommitted',
          })
        ).toMatchObject({
          status: 'unavailable',
          reason: 'not_changed',
          message: 'This file has no uncommitted changes.',
        });
      } finally {
        service.dispose();
      }
    });
  });

  it('reports explicit unavailability for non-Git and unborn worktrees', async () => {
    await withWorkspace(async (workspaceRoot) => {
      const service = new CodeCollabV2Service({ resolveWorkspace: makeResolver(workspaceRoot) });
      try {
        expect(
          await service.openAllChangesDiff({ sessionId: SESSION_ID, scope: 'uncommitted' })
        ).toMatchObject({ status: 'unavailable', reason: 'not_a_git_worktree' });
      } finally {
        service.dispose();
      }
    });

    await withWorkspace(async (workspaceRoot) => {
      await initGitRepoWithCommit(workspaceRoot);
      const service = new CodeCollabV2Service({ resolveWorkspace: makeResolver(workspaceRoot) });
      try {
        expect(
          await service.openAllChangesDiff({ sessionId: SESSION_ID, scope: 'uncommitted' })
        ).toMatchObject({ status: 'unavailable', reason: 'no_commits' });
      } finally {
        service.dispose();
      }
    });
  });

  it('keeps deferred single-file loads on the uncommitted base and never falls back to the diff store', async () => {
    await withWorkspace(async (workspaceRoot) => {
      await initGitRepoWithCommit(workspaceRoot);
      await writeFile(path.join(workspaceRoot, 'file.txt'), 'old\n');
      await gitCommitAll(workspaceRoot, 'init');
      const head = await gitText(workspaceRoot, 'rev-parse', 'HEAD');
      await writeFile(path.join(workspaceRoot, 'file.txt'), 'old\nnew\n');

      const diffStore = new CodeCollabV2DiffStore('workspace-v2', {
        dbPath: path.join(workspaceRoot, 'diff-store.sqlite3'),
      });
      try {
        await diffStore.recordTurnDiffs({
          workspaceRoot,
          ownerSessionId: SESSION_ID,
          turnId: 'turn-stale',
          capturedAtMs: Date.now(),
          events: [
            {
              path: path.join(workspaceRoot, 'file.txt'),
              oldText: 'stale\n',
              newText: 'stale-new\n',
            },
          ],
        });
        const service = new CodeCollabV2Service({
          resolveWorkspace: makeResolver(workspaceRoot),
          diffStore,
          allChangesDiffLimits: {
            perFileMaxRawBytes: 1,
            perFileMaxCompressedBytes: 1,
            responseBudgetCompressedBytes: 1,
          },
        });
        try {
          const batch = await service.openAllChangesDiff({
            sessionId: SESSION_ID,
            scope: 'uncommitted',
          });
          expect(batch).toMatchObject({ status: 'ok', base: head });
          if (batch.status !== 'ok') return;
          expect(batch.entries.find((entry) => entry.path === 'file.txt')?.status).toBe('deferred');

          const single = await service.openCurrentDiff({
            sessionId: SESSION_ID,
            path: 'file.txt',
            scope: 'uncommitted',
          });
          expect(single.status).toBe('ok');
          if (single.status !== 'ok') return;
          expect(plainSnapshotText(single.oldSnapshot)).toBe('old\n');
          expect(plainSnapshotText(single.newSnapshot)).toBe('old\nnew\n');
        } finally {
          service.dispose();
        }
      } finally {
        await diffStore.close();
      }
    });
  });

  it('tracks only uncommitted changes across file-index, stats, manifest, and diffs when default policy is uncommitted', async () => {
    await withWorkspace(async (workspaceRoot) => {
      await initGitRepoWithCommit(workspaceRoot);
      await writeFile(path.join(workspaceRoot, 'base.txt'), 'base\n');
      await writeFile(path.join(workspaceRoot, 'gone.txt'), 'bye\n');
      await gitCommitAll(workspaceRoot, 'base');
      await execFileAsync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], {
        cwd: workspaceRoot,
      });
      await execFileAsync('git', ['checkout', '-b', 'feature'], { cwd: workspaceRoot });
      await writeFile(path.join(workspaceRoot, 'committed.txt'), 'branch commit\n');
      await gitCommitAll(workspaceRoot, 'branch commit');
      const headBefore = await gitText(workspaceRoot, 'rev-parse', 'HEAD');

      await writeFile(path.join(workspaceRoot, 'staged.txt'), 'staged\n');
      await execFileAsync('git', ['add', 'staged.txt'], { cwd: workspaceRoot });
      await writeFile(path.join(workspaceRoot, 'base.txt'), 'base\nunstaged\n');
      await writeFile(path.join(workspaceRoot, 'untracked.txt'), 'untracked\n');
      await rm(path.join(workspaceRoot, 'gone.txt'));

      const collected = collectPublishedSharedStates();
      const resetFlags: Array<boolean | undefined> = [];
      const service = new CodeCollabV2Service({
        resolveWorkspace: async () => ({
          ok: true,
          ownerSessionId: SESSION_ID,
          workspaceRoot,
          allChanges: { scope: 'uncommitted' },
        }),
        publishFileIndex: async (publication) => {
          resetFlags.push(publication.resetDiffGenerations);
          await collected.publishFileIndex(publication);
        },
      });
      try {
        await service.refreshSharedState({ sessionId: SESSION_ID }, { forcePublish: true });
        const firstPublished = collected.published.at(-1);
        expect(Object.keys(firstPublished?.allChanges ?? {}).toSorted()).toEqual([
          'base.txt',
          'gone.txt',
          'staged.txt',
          'untracked.txt',
        ]);
        expect(firstPublished?.allChanges['committed.txt']).toBeUndefined();
        expect(firstPublished?.allChangesDiffStats).toEqual({
          files: 4,
          allChange: { add: 3, del: 1 },
        });

        const batch = await service.openAllChangesDiff({ sessionId: SESSION_ID });
        expect(batch).toMatchObject({ status: 'ok', base: headBefore });
        expect(entryPaths(batch)).toEqual(['base.txt', 'gone.txt', 'staged.txt', 'untracked.txt']);

        const manifest = await service.openDiffManifest({ sessionId: SESSION_ID });
        expect(manifest.status).toBe('ok');
        if (manifest.status !== 'ok') throw new Error('Expected manifest.');
        expect(manifest.base).toBe(headBefore);
        expect(manifest.entries.map((entry) => entry.path).toSorted()).toEqual([
          'base.txt',
          'gone.txt',
          'staged.txt',
          'untracked.txt',
        ]);

        expect(
          await service.openCurrentDiff({ sessionId: SESSION_ID, path: 'committed.txt' })
        ).toMatchObject({
          status: 'unavailable',
          reason: 'not_changed',
          message: 'This file has no uncommitted changes.',
        });

        resetFlags.length = 0;
        await execFileAsync('git', ['update-ref', 'refs/remotes/origin/main', headBefore], {
          cwd: workspaceRoot,
        });
        await service.refreshSharedState({ sessionId: SESSION_ID }, { forcePublish: true });
        expect(resetFlags.at(-1)).toBe(false);

        await gitCommitAll(workspaceRoot, 'commit local work');
        const headAfter = await gitText(workspaceRoot, 'rev-parse', 'HEAD');
        await service.refreshSharedState({ sessionId: SESSION_ID }, { forcePublish: true });
        expect(resetFlags.at(-1)).toBe(true);
        expect(collected.published.at(-1)?.allChanges).toEqual({});
        expect(collected.published.at(-1)?.allChangesDiffStats).toEqual({
          files: 0,
          allChange: { add: 0, del: 0 },
        });
        const afterBatch = await service.openAllChangesDiff({ sessionId: SESSION_ID });
        expect(afterBatch).toMatchObject({ status: 'ok', base: headAfter });
        expect(entryPaths(afterBatch)).toEqual([]);
      } finally {
        service.dispose();
      }
    });
  });

  it('preserves diff-store fallback outside Git and in unborn Git repos when default policy is uncommitted', async () => {
    for (const mode of ['non-git', 'unborn'] as const) {
      await withWorkspace(async (workspaceRoot) => {
        if (mode === 'unborn') {
          await execFileAsync('git', ['init'], { cwd: workspaceRoot });
        }
        await writeFile(path.join(workspaceRoot, 'note.txt'), 'before\nafter\n');
        const diffStore = new CodeCollabV2DiffStore('workspace-v2', {
          dbPath: path.join(workspaceRoot, 'diff-store.sqlite3'),
        });
        try {
          const nowMs = Date.now();
          await diffStore.recordTurnDiffs({
            workspaceRoot,
            ownerSessionId: SESSION_ID,
            turnId: `turn-${mode}`,
            capturedAtMs: nowMs,
            recordedAtMs: nowMs,
            events: [
              {
                path: path.join(workspaceRoot, 'note.txt'),
                oldText: 'before\n',
                newText: 'before\nafter\n',
              },
            ],
          });
          const collected = collectPublishedSharedStates();
          const service = new CodeCollabV2Service({
            resolveWorkspace: async () => ({
              ok: true,
              ownerSessionId: SESSION_ID,
              workspaceRoot,
              allChanges: { scope: 'uncommitted' },
            }),
            diffStore,
            publishFileIndex: collected.publishFileIndex,
          });
          try {
            await service.refreshSharedState({ sessionId: SESSION_ID }, { forcePublish: true });
            expect(collected.published.at(-1)?.allChanges).toEqual({
              'note.txt': { diff: [1, 0] },
            });
            const batch = await service.openAllChangesDiff({ sessionId: SESSION_ID });
            expect(batch).toMatchObject({ status: 'ok', base: 'diff-store' });
            expect(entryPaths(batch)).toEqual(['note.txt']);
            const manifest = await service.openDiffManifest({ sessionId: SESSION_ID });
            expect(manifest).toMatchObject({ status: 'ok', base: 'diff-store' });
            expect(
              await service.openCurrentDiff({ sessionId: SESSION_ID, path: 'note.txt' })
            ).toMatchObject({ status: 'ok', path: 'note.txt', add: 1, del: 0 });
            expect(
              await service.openAllChangesDiff({ sessionId: SESSION_ID, scope: 'uncommitted' })
            ).toMatchObject({
              status: 'unavailable',
              reason: mode === 'non-git' ? 'not_a_git_worktree' : 'no_commits',
            });
          } finally {
            service.dispose();
          }
        } finally {
          await diffStore.close();
        }
      });
    }
  });
});

describe('CodeCollabV2Service on-demand queries and batched manifest generation', () => {
  it('serves searchFiles, listDir, and checkPaths as pure reads without starting watchers or publishing Flock', async () => {
    await withWorkspace(async (workspaceRoot) => {
      await initGitRepoWithCommit(workspaceRoot);
      await mkdir(path.join(workspaceRoot, 'src', 'nested'), { recursive: true });
      await mkdir(path.join(workspaceRoot, 'ignored-dir'), { recursive: true });
      await writeFile(path.join(workspaceRoot, '.gitignore'), 'ignored-dir/\n*.log\n');
      await writeFile(path.join(workspaceRoot, 'src', 'alpha.ts'), 'export const a = 1;\n');
      await writeFile(
        path.join(workspaceRoot, 'src', 'nested', 'beta.ts'),
        'export const b = 2;\n'
      );
      await writeFile(path.join(workspaceRoot, 'ignored-dir', 'skip.ts'), 'ignored\n');
      await writeFile(path.join(workspaceRoot, 'debug.log'), 'ignored\n');
      await gitCommitAll(workspaceRoot, 'seed');

      let watchSubscribes = 0;
      let publishCount = 0;
      const service = new CodeCollabV2Service({
        resolveWorkspace: makeResolver(workspaceRoot),
        workspaceWatchCoordinator: {
          subscribe: async ({ workspaceRoot: root }) => {
            watchSubscribes += 1;
            return { canonicalRoot: root, release: () => {} };
          },
        },
        publishFileIndex: async () => {
          publishCount += 1;
        },
      });
      try {
        const searchInitial = await service.searchFiles({
          sessionId: SESSION_ID,
          query: 'alpha',
          limit: 10,
        });
        expect(searchInitial).toMatchObject({
          status: 'ok',
          paths: ['src/alpha.ts'],
          truncated: false,
        });
        const searchIgnored = await service.searchFiles({
          sessionId: SESSION_ID,
          query: 'skip',
          limit: 10,
        });
        expect(searchIgnored.paths).toEqual([]);

        const page1 = await service.listDir({
          sessionId: SESSION_ID,
          path: '.',
          limit: 1,
        });
        expect(page1.status).toBe('ok');
        expect(page1.entries).toHaveLength(1);
        expect(page1.nextCursor).toBeTruthy();
        const page2 = await service.listDir({
          sessionId: SESSION_ID,
          path: '.',
          limit: 20,
          cursor: page1.nextCursor,
        });
        const allRootEntries = [...page1.entries, ...page2.entries].map(
          (e) => `${e.kind}:${e.name}`
        );
        expect(allRootEntries).toContain('dir:src');
        expect(allRootEntries).not.toContain('dir:ignored-dir');
        expect(allRootEntries).not.toContain('file:debug.log');

        const outsideDir = await mkdtemp(path.join(tmpdir(), 'code-collab-escape-'));
        try {
          await writeFile(path.join(outsideDir, 'secret.txt'), 'outside\n');
          await symlink(outsideDir, path.join(workspaceRoot, 'escape'));
          await symlink(path.join(workspaceRoot, '.git'), path.join(workspaceRoot, 'git-link'));

          const checked = await service.checkPaths({
            sessionId: SESSION_ID,
            paths: [
              'src/alpha.ts',
              'src/nested',
              'missing/file.ts',
              '../outside.txt',
              'escape/secret.txt',
              '.git/HEAD',
              'git-link/HEAD',
            ],
          });
          expect(checked).toEqual({
            status: 'ok',
            existing: ['src/alpha.ts'],
            directories: ['src/nested'],
          });

          const rootListing = await service.listDir({
            sessionId: SESSION_ID,
            path: '.',
            limit: 50,
          });
          const rootNames = rootListing.entries.map((entry) => entry.name);
          expect(rootNames).not.toContain('escape');
          expect(rootNames).not.toContain('git-link');
          expect(rootNames).not.toContain('.git');

          await expect(
            service.listDir({ sessionId: SESSION_ID, path: '../outside' })
          ).rejects.toThrow();
          await expect(service.listDir({ sessionId: SESSION_ID, path: '.git' })).rejects.toThrow();
          await expect(
            service.listDir({ sessionId: SESSION_ID, path: 'escape' })
          ).rejects.toThrow();
        } finally {
          await rm(path.join(workspaceRoot, 'git-link'), { force: true });
          await rm(path.join(workspaceRoot, 'escape'), { force: true });
          await rm(outsideDir, { recursive: true, force: true });
        }

        // None of the pure-read queries should have booted watchers or published a Flock index.
        expect(watchSubscribes).toBe(0);
        expect(publishCount).toBe(0);

        // Write a new file and delete a tracked file while the search cache is warm: cache serves
        // the prior index until saveText invalidates the workspace root.
        await writeFile(path.join(workspaceRoot, 'src', 'gamma.ts'), 'export const g = 3;\n');
        await rm(path.join(workspaceRoot, 'src', 'nested', 'beta.ts'));
        expect(
          (await service.searchFiles({ sessionId: SESSION_ID, query: 'gamma', limit: 10 })).paths
        ).toEqual([]);

        const opened = await service.openText({ sessionId: SESSION_ID, path: 'src/alpha.ts' });
        const saved = await service.saveText({
          sessionId: SESSION_ID,
          path: 'src/alpha.ts',
          requestedByUserId: 'user-1',
          baseDigest: opened.digest,
          text: { encoding: 'plain', text: 'export const a = 2;\n', rawBytes: 20 },
        });
        expect(saved.status).toBe('ok');
        const searchAfterSave = await service.searchFiles({
          sessionId: SESSION_ID,
          query: 'gamma',
          limit: 10,
        });
        expect(searchAfterSave.paths).toEqual(['src/gamma.ts']);
        // Deleted tracked files are excluded from on-demand search results once refreshed.
        expect(
          (await service.searchFiles({ sessionId: SESSION_ID, query: 'beta', limit: 10 })).paths
        ).toEqual([]);
      } finally {
        await service.dispose();
      }
    });

    // Non-Git workspaces fall back cleanly to directory walking without failing search.
    await withWorkspace(async (nonGitRoot) => {
      await mkdir(path.join(nonGitRoot, 'notes'), { recursive: true });
      await writeFile(path.join(nonGitRoot, 'notes', 'todo.md'), '# todo\n');
      const service = new CodeCollabV2Service({
        readOnly: true,
        resolveWorkspace: makeResolver(nonGitRoot),
      });
      try {
        expect(
          await service.searchFiles({ sessionId: SESSION_ID, query: 'todo', limit: 10 })
        ).toEqual({
          status: 'ok',
          paths: ['notes/todo.md'],
          truncated: false,
        });
      } finally {
        await service.dispose();
      }
    });
  });

  it('batches multi-file Git base blobs and tags manifest entries with getPublishedDiffGeneration', async () => {
    await withWorkspace(async (workspaceRoot) => {
      await initGitRepoWithCommit(workspaceRoot);
      await writeFile(path.join(workspaceRoot, 'one.txt'), 'one-old\n');
      await writeFile(path.join(workspaceRoot, 'two.txt'), 'two-old\n');
      await gitCommitAll(workspaceRoot, 'base');
      await writeFile(path.join(workspaceRoot, 'one.txt'), 'one-new\n');
      await writeFile(path.join(workspaceRoot, 'two.txt'), 'two-new\n');

      let currentGen = 'epoch.7';
      const service = new CodeCollabV2Service({
        readOnly: true,
        resolveWorkspace: makeResolver(workspaceRoot),
        getPublishedDiffGeneration: () => currentGen,
      });
      try {
        const manifest = await service.openDiffManifest({ sessionId: SESSION_ID });
        expect(manifest.status).toBe('ok');
        if (manifest.status !== 'ok') return;
        const parsedManifest = CodeCollabOpenDiffManifestResponseSchema.parse(manifest);
        expect(parsedManifest.status).toBe('ok');
        expect(manifest.entries).toHaveLength(2);
        for (const entry of manifest.entries) {
          expect(entry.status).toBe('ok');
          expect(entry.version).toBe('epoch.7');
        }
        const one = manifest.entries.find((e) => e.path === 'one.txt');
        const two = manifest.entries.find((e) => e.path === 'two.txt');
        expect(one?.base?.key).toMatch(/^git:[0-9a-f]{40}$/);
        expect(one?.head?.key).toBe(digestText('one-new\n'));
        expect(two?.base?.key).toMatch(/^git:[0-9a-f]{40}$/);
        expect(two?.head?.key).toBe(digestText('two-new\n'));

        const blobOne = await service.readBlob({
          sessionId: SESSION_ID,
          key: one!.base!.key,
          offset: 0,
          length: 1024,
        });
        const blobTwo = await service.readBlob({
          sessionId: SESSION_ID,
          key: two!.base!.key,
          offset: 0,
          length: 1024,
        });
        expect(gunzipSync(Buffer.from(blobOne.data, 'base64')).toString('utf8')).toBe('one-old\n');
        expect(gunzipSync(Buffer.from(blobTwo.data, 'base64')).toString('utf8')).toBe('two-old\n');

        currentGen = 'epoch.8';
        const nextManifest = await service.openDiffManifest({ sessionId: SESSION_ID });
        expect(nextManifest.status).toBe('ok');
        if (nextManifest.status === 'ok') {
          expect(nextManifest.entries.every((e) => e.version === 'epoch.8')).toBe(true);
        }
      } finally {
        await service.dispose();
      }
    });
  });

  it('batchReadGitBaseBlobs handles shared OIDs, symlinks, missing/too-large files, cached OIDs, and invalid refs', async () => {
    await withWorkspace(async (workspaceRoot) => {
      await initGitRepoWithCommit(workspaceRoot);
      const dupContent = 'identical-content\n'.repeat(2_200);
      await writeFile(path.join(workspaceRoot, 'dup-a.txt'), dupContent);
      await writeFile(path.join(workspaceRoot, 'dup-b.txt'), dupContent);
      await writeFile(path.join(workspaceRoot, 'other.txt'), 'other-blob-payload\n'.repeat(2_200));
      await writeFile(path.join(workspaceRoot, 'big.txt'), 'x'.repeat(70_000));
      await writeFile(path.join(workspaceRoot, 'cached.txt'), 'cached-body\n');
      await symlink('dup-a.txt', path.join(workspaceRoot, 'link.txt'));
      await gitCommitAll(workspaceRoot, 'batch-fixtures');

      const cachedOid = (await gitText(workspaceRoot, 'rev-parse', 'HEAD:cached.txt')).trim();
      const cachedBuffer = Buffer.from('cached-body\n', 'utf8');

      const results = await batchReadGitBaseBlobs({
        repository: workspaceRoot,
        base: 'HEAD',
        paths: [
          'dup-a.txt',
          'dup-b.txt',
          'other.txt',
          'big.txt',
          'cached.txt',
          'link.txt',
          'absent.txt',
        ],
        maxRawBytes: 64_000,
        getCachedBlob: (oid) => (oid === cachedOid ? cachedBuffer : undefined),
      });
      expect(results).not.toBeNull();
      if (!results) return;

      const dupA = results.get('dup-a.txt');
      const dupB = results.get('dup-b.txt');
      expect(dupA?.status).toBe('blob');
      expect(dupB?.status).toBe('blob');
      if (dupA?.status === 'blob' && dupB?.status === 'blob') {
        expect(dupA.oid).toBe(dupB.oid);
        expect(dupA.bytes.toString('utf8')).toBe(dupContent);
        expect(dupB.bytes.toString('utf8')).toBe(dupContent);
        // Copied out of the combined cat-file stdout buffer (not pinning the full process stdout).
        expect(dupA.bytes.buffer.byteLength).toBe(dupA.bytes.byteLength);
      }

      expect(results.get('big.txt')).toEqual({ status: 'too_large' });
      expect(results.get('cached.txt')).toEqual({
        status: 'blob',
        oid: cachedOid,
        size: cachedBuffer.byteLength,
        bytes: cachedBuffer,
      });
      expect(results.get('link.txt')).toEqual({ status: 'binary' });
      expect(results.get('absent.txt')).toEqual({ status: 'missing' });

      // Invalid ref degrades cleanly to null instead of throwing.
      const invalid = await batchReadGitBaseBlobs({
        repository: workspaceRoot,
        base: 'refs/heads/does-not-exist',
        paths: ['dup-a.txt'],
        maxRawBytes: 512,
      });
      expect(invalid).toBeNull();
    });
  });

  it('serves multi-root on-demand queries, shared search-cache invalidation, and diff blobs across real LoroStreamsMachineRpcServer/Client', async () => {
    await withWorkspace(async (mainRoot) => {
      const memberRoot = await mkdtemp(path.join(tmpdir(), 'lody-code-collab-member-'));
      try {
        await initGitRepoWithCommit(mainRoot);
        await mkdir(path.join(mainRoot, 'src'), { recursive: true });
        await writeFile(path.join(mainRoot, 'src', 'app.ts'), 'export const v = 1;\n');
        await gitCommitAll(mainRoot, 'initial');
        await writeFile(path.join(mainRoot, 'src', 'app.ts'), 'export const v = 2;\n');
        await writeFile(path.join(memberRoot, 'beta.md'), 'beta\n');

        const fileRoots = [
          { id: 'main', absolutePath: mainRoot },
          { id: 'member:docs', absolutePath: memberRoot },
        ];
        const resolveWorkspace: CodeCollabV2WorkspaceResolver = async (sessionId, options) => {
          if (sessionId !== SESSION_ID) {
            return { ok: false, code: 'workspace_root_unavailable', message: 'unknown session' };
          }
          const root = fileRoots.find((candidate) => candidate.id === (options?.rootId ?? 'main'));
          if (!root) {
            return { ok: false, code: 'permission_denied', message: 'unknown root' };
          }
          return {
            ok: true,
            ownerSessionId: SESSION_ID,
            workspaceRoot: root.absolutePath,
            fileRoots,
          };
        };

        // Mirror message-handler.ts: writer owns saveText + published generations; read-only
        // reader shares the exact same WorkspaceFileSearchCache and generation lookup.
        const writerService = new CodeCollabV2Service({
          resolveWorkspace,
          publishFileIndex: async () => {},
        });
        await writerService.refreshSharedState({ sessionId: SESSION_ID }, { forcePublish: true });
        const readerService = new CodeCollabV2Service({
          readOnly: true,
          resolveWorkspace,
          searchCache: writerService.getSharedSearchCache(),
          getPublishedDiffGeneration: (ownerSessionId, fileKey) =>
            writerService.getPublishedDiffGeneration(ownerSessionId, fileKey),
        });

        const streamClient = makeTransport();
        const workspaceId = 'ws-contract' as WorkspaceId;
        const machineId = 'machine-contract' as MachineId;
        const server = new LoroStreamsMachineRpcServer({
          workspaceId,
          machineId,
          streamClient,
          logger: getDefaultLogger(),
          getMachineStatus: async () => {
            throw new Error('Unused');
          },
          refreshMachineAcpCapabilities: async () => {
            throw new Error('Unused');
          },
          resolveCodeCollabOwnerSessionId: async (sessionId) => sessionId,
          saveCodeCollabText: async (request) => await writerService.saveText(request),
          openCodeCollabDiffManifest: async (request, context) =>
            await readerService.openDiffManifest(request, context),
          readCodeCollabBlob: async (request, context) =>
            await readerService.readBlob(request, context),
          searchCodeCollabFiles: async (request) => await readerService.searchFiles(request),
          listCodeCollabDirectory: async (request) => await readerService.listDir(request),
          checkCodeCollabPaths: async (request) => await readerService.checkPaths(request),
        });
        const client = new LoroStreamsMachineRpcClient({ workspaceId, machineId, streamClient });

        try {
          await server.start();
          await client.start();

          // 1. Multi-root RPC routing on member:docs (search + listDir + checkPaths).
          expect(
            await client.requestCodeCollabSearchFiles({
              sessionId: SESSION_ID,
              rootId: 'member:docs',
              query: 'beta',
            })
          ).toMatchObject({ status: 'ok', paths: ['beta.md'] });
          expect(
            await client.requestCodeCollabListDir({
              sessionId: SESSION_ID,
              rootId: 'member:docs',
              path: '',
            })
          ).toMatchObject({ status: 'ok', entries: [{ name: 'beta.md', kind: 'file' }] });
          expect(
            await client.requestCodeCollabCheckPaths({
              sessionId: SESSION_ID,
              rootId: 'member:docs',
              paths: ['beta.md', 'missing.md'],
            })
          ).toEqual({ status: 'ok', existing: ['beta.md'] });

          // 2. Writer saveText invalidates the shared WorkspaceFileSearchCache observed by readerService.
          expect(
            await client.requestCodeCollabSearchFiles({ sessionId: SESSION_ID, query: 'fresh' })
          ).toMatchObject({ status: 'ok', paths: [] });
          await writeFile(
            path.join(mainRoot, 'src', 'fresh-saved.ts'),
            'export const fresh = 1;\n'
          );
          expect(
            await client.requestCodeCollabSearchFiles({ sessionId: SESSION_ID, query: 'fresh' })
          ).toMatchObject({ status: 'ok', paths: [] });

          const updatedAppText = 'export const v = 3;\n';
          expect(
            await client.requestCodeCollabSaveText({
              sessionId: SESSION_ID,
              requestedByUserId: 'user-1',
              path: 'src/app.ts',
              baseDigest: digestText('export const v = 2;\n'),
              text: {
                encoding: 'plain',
                text: updatedAppText,
                rawBytes: Buffer.byteLength(updatedAppText, 'utf8'),
              },
            })
          ).toMatchObject({ status: 'ok', path: 'src/app.ts' });

          expect(
            await client.requestCodeCollabSearchFiles({ sessionId: SESSION_ID, query: 'fresh' })
          ).toMatchObject({ status: 'ok', paths: ['src/fresh-saved.ts'] });

          // 3. open-diff-manifest carries writer's published generation, and read-blob decodes base/head.
          const manifest = await client.requestCodeCollabOpenDiffManifest({
            sessionId: SESSION_ID,
          });
          if (manifest?.status !== 'ok') throw new Error('Expected diff manifest.');
          const appEntry = manifest.entries.find((entry) => entry.path === 'src/app.ts');
          const generation = writerService.getPublishedDiffGeneration(SESSION_ID, 'src/app.ts');
          expect(generation).toBeTruthy();
          expect(appEntry).toMatchObject({ status: 'ok', version: generation });
          if (appEntry?.status !== 'ok' || !appEntry.base || !appEntry.head) {
            throw new Error('Expected base and head blob refs for src/app.ts.');
          }
          const [baseBlob, headBlob] = await Promise.all([
            client.requestCodeCollabReadBlob({
              sessionId: SESSION_ID,
              key: appEntry.base.key,
              offset: 0,
              length: 4096,
            }),
            client.requestCodeCollabReadBlob({
              sessionId: SESSION_ID,
              key: appEntry.head.key,
              offset: 0,
              length: 4096,
            }),
          ]);
          if (!baseBlob || 'status' in baseBlob || !headBlob || 'status' in headBlob) {
            throw new Error('Expected base and head blobs.');
          }
          expect(gunzipSync(Buffer.from(baseBlob.data, 'base64')).toString('utf8')).toBe(
            'export const v = 1;\n'
          );
          expect(gunzipSync(Buffer.from(headBlob.data, 'base64')).toString('utf8')).toBe(
            'export const v = 3;\n'
          );
        } finally {
          await client.stop();
          await server.stop();
          await readerService.dispose();
          await writerService.dispose();
        }
      } finally {
        await rm(memberRoot, { recursive: true, force: true });
      }
    });
  });
});

describe('Code Collab v3 Node Host', () => {
  it('serves verified owner reads to a shared login across two targets, revalidating only expired scopes', async () => {
    await withWorkspace(async (root) => {
      const bytes = Buffer.from('abcdefghijklmnop'.repeat(8192));
      await writeFile(path.join(root, 'file.txt'), bytes);
      await writeFile(path.join(root, '.npmrc'), 'restricted');
      const workspaceId = 'v3-workspace' as WorkspaceId;
      const streamClient = makeTransport();
      let clock = 1800000000000;
      const now = () => clock;
      const life = new AbortController();
      const replyRootKey = randomBytes(32);
      const proofs = new Set<string>();
      const signProof = createEd25519CodeCollabV3ReadProofSigner({
        workspaceId,
        signal: life.signal,
        now,
        onGeneration: () => {},
        issueIdentity: async (input) => {
          const claims = {
            ...input,
            subjectUserId: 'owner',
            authGeneration: randomUUID(),
            expiresAt: clock + 900000,
          };
          const grantToken =
            'rpc-identity-v1.' +
            Buffer.from(JSON.stringify(claims)).toString('base64url') +
            '.' +
            randomBytes(32).toString('base64url');
          proofs.add(grantToken);
          return { ...claims, grantToken, replyRootKey: replyRootKey.toString('base64url') };
        },
      });
      const grants: string[] = [];
      const hosts = ['node-a', 'node-b'].map((name) => {
        const machineId = name as MachineId;
        const reader = new CodeCollabV3Reader({ now, resolveWorkspace: makeResolver(root) });
        const captured: LoroStreamsRpcRequest[] = [];
        const serve = createStreamsReadHost({
          workspaceId,
          machineId,
          reader,
          userId: 'owner',
          now,
          active: () => true,
          target: async () => ({ ownerSessionId: SESSION_ID, workspaceRoot: root }),
          authorize: async (input) => {
            if (!proofs.has(input.grantToken) || input.machineId !== name) return null;
            const claims = JSON.parse(
              Buffer.from(input.grantToken.split('.')[1]!, 'base64url').toString('utf8')
            );
            grants.push(input.machineId);
            return {
              allowed: true,
              popPublicKey: claims.popPublicKey,
              callerDeviceId: claims.callerDeviceId,
              authGeneration: claims.authGeneration,
              subjectUserId: claims.subjectUserId,
              expiresAt: clock + 120000,
              replyKey: createHmac('sha256', replyRootKey)
                .update('lody.rpc.machine.v1\0' + name)
                .digest('base64url'),
            };
          },
        });
        const server = new LoroStreamsMachineRpcServer({
          workspaceId,
          machineId,
          streamClient,
          now,
          logger: getDefaultLogger(),
          getMachineStatus: async () => {
            throw new Error('unused');
          },
          refreshMachineAcpCapabilities: async () => {
            throw new Error('unused');
          },
          serveCollabRead: async (req, signal) => {
            captured.push(req);
            return serve(req, signal);
          },
        });
        const client = new LoroStreamsMachineRpcClient({
          workspaceId,
          machineId,
          streamClient,
          now,
        });
        const transport = createPlainStreamsCodeCollabV3Transport({
          client,
          ownerSessionId: SESSION_ID,
          signProof,
          getTrustedRemoteContext: () => reader.streams,
        });
        return { client, server, reader, transport, captured, serve };
      });
      try {
        await Promise.all(
          hosts.map(async (h) => {
            await h.server.start();
            await h.client.start();
          })
        );
        const target = { sessionId: SESSION_ID, rootId: 'main' };
        const opened = await Promise.all(
          hosts.map(async (h) => {
            const result = await h.transport.query({
              ...target,
              kind: 'file',
              path: 'file.txt',
              requireDigest: true,
            });
            if (result?.status !== 'ok' || !('file' in result))
              throw new Error('expected file descriptor ' + JSON.stringify(result));
            expect(result.file.digest).toBe(digestText(bytes.toString()));
            return { ...h, handle: result.file.handle };
          })
        );
        expect(proofs.size).toBe(1);
        expect(grants.toSorted()).toEqual(['node-a', 'node-b']);
        await Promise.all(
          opened.map(async (h) => {
            for (let i = 0; i < 100; i++) {
              const read = await h.transport.read({
                ...target,
                handle: h.handle,
                offset: i * 1024,
                length: 1024,
                acceptEncodings: ['raw'],
              });
              if (read?.status !== 'ok') throw new Error('expected authorized block');
              expect(
                Buffer.from(read.blocks[0]!.data, 'base64').equals(
                  bytes.subarray(i * 1024, i * 1024 + 1024)
                )
              ).toBe(true);
            }
            expect(
              await h.transport.query({ ...target, kind: 'file', path: '.npmrc' })
            ).toMatchObject({ status: 'error', code: 'permission_denied' });
            const request = h.captured[0]!;
            if (request.method !== 'code-collab/v3-query') throw new Error('expected query');
            expect(await h.serve(request, life.signal)).toBeNull();
            expect(await h.serve({ ...request, id: 'another-id' }, life.signal)).toBeNull();
            const nonOwner = createStreamsReadHost({
              workspaceId,
              machineId: request.machineId,
              reader: h.reader,
              userId: 'other-owner',
              now,
              active: () => true,
              target: async () => ({ ownerSessionId: SESSION_ID, workspaceRoot: root }),
              authorize: async () => {
                throw new Error('must reject a signed non-owner before lookup');
              },
            });
            expect(await nonOwner(request, life.signal)).toBeNull();
            const denied = createStreamsReadHost({
              workspaceId,
              machineId: request.machineId,
              reader: h.reader,
              userId: 'owner',
              now,
              active: () => true,
              target: async () => ({ ownerSessionId: SESSION_ID, workspaceRoot: root }),
              authorize: async () => ({ allowed: false }),
            });
            expect(await denied(request, life.signal)).toBeNull();
          })
        );
        expect(grants).toHaveLength(2);
        expect(
          await opened[0]!.transport.read({
            ...target,
            handle: opened[1]!.handle,
            offset: 0,
            length: 100,
          })
        ).toMatchObject({ status: 'error', code: 'stale' });
        clock += 120000;
        for (const h of opened)
          expect(
            await h.transport.read({ ...target, handle: h.handle, offset: 0, length: 1024 })
          ).toMatchObject({ status: 'ok' });
        expect(proofs.size).toBe(1);
        expect(grants.toSorted()).toEqual(['node-a', 'node-a', 'node-b', 'node-b']);
        clock += 780000;
        const first = opened[0]!;
        expect(
          await first.transport.query({ ...target, kind: 'file', path: 'file.txt' })
        ).toMatchObject({ status: 'ok' });
        expect(proofs.size).toBe(2);
        expect(
          await first.transport.read({ ...target, handle: first.handle, offset: 0, length: 1024 })
        ).toMatchObject({ status: 'error' });
      } finally {
        life.abort();
        for (const h of hosts) {
          await h.client.stop();
          await h.server.stop();
          h.reader.dispose();
        }
      }
    });
  });
  it('pages one root, fences other principals, rejects stale files and reads both diff sides', async () => {
    await withWorkspace(async (root) => {
      await initGitRepoWithCommit(root);
      await writeFile(path.join(root, 'a.txt'), 'before\n');
      await gitCommitAll(root, 'original');
      await writeFile(path.join(root, 'a.txt'), 'after\n');
      await writeFile(path.join(root, 'b.txt'), 'second\n');
      await symlink('.npmrc', path.join(root, 'alias.txt'));
      await writeFile(path.join(root, '.npmrc'), 'restricted');
      const reader = new CodeCollabV3Reader({
        now: () => 1000,
        resolveWorkspace: makeResolver(root),
      });
      const target = { ownerSessionId: SESSION_ID, workspaceRoot: root };
      const route = {
        sessionId: SESSION_ID,
        rootId: 'main',
        hostInstance: reader.local.hostInstance,
        capabilityGeneration: 1,
      };
      const query = (params: object, principal = 'local') =>
        reader.run('code-collab/v3-query', { ...route, ...params }, principal, target);
      try {
        expect(await query({ kind: 'file', path: 'alias.txt' })).toMatchObject({
          code: 'permission_denied',
        });
        expect(await query({ kind: 'check', paths: ['.npmrc'] })).toMatchObject({
          entries: [{ kind: 'unavailable' }],
        });
        const first = await query({ kind: 'dir', path: '', limit: 1 });
        if (
          first.status !== 'ok' ||
          !('nextCursor' in first) ||
          !('revision' in first) ||
          !first.nextCursor
        )
          throw new Error('expected directory cursor');
        expect(
          await query({ kind: 'dir', path: '', limit: 1, cursor: first.nextCursor }, 'other')
        ).toMatchObject({ code: 'stale' });
        expect(
          await query({ kind: 'dir', path: '', limit: 1, cursor: first.nextCursor })
        ).toMatchObject({ status: 'ok', revision: first.revision });
        expect(await query({ kind: 'check', paths: ['a.txt', 'not-here'] })).toMatchObject({
          entries: [{ kind: 'file' }, { kind: 'missing' }],
        });
        expect(await query({ kind: 'search', q: 'a.txt' })).toMatchObject({
          entries: expect.arrayContaining([expect.objectContaining({ path: 'a.txt' })]),
        });
        const source = { kind: 'current', scope: 'uncommitted' };
        const page = await reader.run('code-collab/v3-diff', { ...route, source }, 'local', target);
        if (page.status !== 'ok' || !('comparisonId' in page))
          throw new Error('expected current diff');
        const comparisonId = page.comparisonId;
        expect(
          await reader.run(
            'code-collab/v3-diff',
            { ...route, source, path: '.npmrc' },
            'local',
            target
          )
        ).toMatchObject({ code: 'permission_denied' });
        const files = await reader.run(
          'code-collab/v3-diff',
          { ...route, source, path: 'a.txt', comparisonId },
          'local',
          target
        );
        if (files.status !== 'ok' || !('details' in files))
          throw new Error('expected details ' + JSON.stringify(files));
        const file = files.details[0]!;
        const reads = [file.base!, file.head!].map((v) => ({
          handle: v.handle,
          offset: 0,
          length: v.rawBytes,
        }));
        const sides = await reader.run(
          'code-collab/v3-diff-read',
          { ...route, comparisonId, reads },
          'local',
          target
        );
        if (sides.status !== 'ok' || !('results' in sides)) throw new Error('expected sides');
        expect(
          sides.results.map((r) => Buffer.from(r.blocks![0]!.data, 'base64').toString())
        ).toEqual(['before\n', 'after\n']);
        expect(
          await reader.run(
            'code-collab/v3-diff',
            { ...route, source: { kind: 'turn', turnId: 'unknown' } },
            'local',
            target
          )
        ).toMatchObject({ code: 'turn_unavailable' });
        const opened = await query({ kind: 'file', path: 'a.txt' });
        if (opened.status !== 'ok' || !('file' in opened)) throw new Error('expected file');
        await writeFile(path.join(root, 'a.txt'), 'edited again');
        expect(
          await reader.run(
            'code-collab/v3-read',
            { ...route, handle: opened.file.handle, offset: 0, length: 1 },
            'local',
            target
          )
        ).toMatchObject({ code: 'stale' });
        expect(await reader.run('code-collab/v3-save', {}, 'local', target)).toMatchObject({
          code: 'permission_denied',
        });
      } finally {
        reader.dispose();
      }
    });
  });

  it('supports chunked > 5 MiB binary reads up to 100 MiB with entitlement gating, handles non-UTF-8 PDFs as binary, and marks skipped diff entries limited', async () => {
    await withWorkspace(async (root) => {
      await initGitRepoWithCommit(root);
      await writeFile(path.join(root, 'base.txt'), 'hello\n');
      await gitCommitAll(root, 'init');

      // 6 MiB binary file (> 5 MiB preview limit, <= 100 MiB chunked limit).
      const sixMiB = 6 * 1024 * 1024;
      const mp4Fd = await open(path.join(root, 'clip.mp4'), 'w');
      try {
        await mp4Fd.write(Buffer.from('\x00\x00\x00\x18ftypisom'), 0, 12, 0);
        await mp4Fd.write(Buffer.from('TAIL_MP4'), 0, 8, sixMiB - 8);
      } finally {
        await mp4Fd.close();
      }

      // Sparse 100 MiB + 1 byte file (> 100 MiB ceiling).
      const over100MiB = 100 * 1024 * 1024 + 1;
      const hugeFd = await open(path.join(root, 'huge.bin'), 'w');
      try {
        await hugeFd.truncate(over100MiB);
      } finally {
        await hugeFd.close();
      }

      // PDF-like file with non-UTF-8 bytes and no NUL bytes.
      const pdfBytes = Buffer.from([
        0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a,
      ]);
      await writeFile(path.join(root, 'doc.pdf'), pdfBytes);

      let paid = false;
      const reader = new CodeCollabV3Reader({
        now: () => 1000,
        resolveWorkspace: makeResolver(root),
        canDownloadLargeFiles: async () => paid,
      });
      const target = { ownerSessionId: SESSION_ID, workspaceRoot: root };
      const route = {
        sessionId: SESSION_ID,
        rootId: 'main',
        hostInstance: reader.local.hostInstance,
        capabilityGeneration: 1,
      };
      try {
        // PDF without NUL classifies as binary (not invalid_encoding).
        const pdf = await reader.run(
          'code-collab/v3-query',
          { ...route, kind: 'file', path: 'doc.pdf' },
          'local',
          target,
          { remote: false }
        );
        expect(pdf).toMatchObject({
          status: 'ok',
          file: { kind: 'binary', rawBytes: pdfBytes.length },
        });

        // 6 MiB binary rejected without requireDigest: false.
        expect(
          await reader.run(
            'code-collab/v3-query',
            { ...route, kind: 'file', path: 'clip.mp4' },
            'local',
            target,
            { remote: false }
          )
        ).toMatchObject({ status: 'error', code: 'too_large' });

        // Local requireDigest: false issues read-only handle without digest and serves tail range.
        const localLarge = await reader.run(
          'code-collab/v3-query',
          { ...route, kind: 'file', path: 'clip.mp4', requireDigest: false },
          'local',
          target,
          { remote: false }
        );
        if (localLarge.status !== 'ok' || !('file' in localLarge)) {
          throw new Error('expected file handle ' + JSON.stringify(localLarge));
        }
        expect(localLarge.file.kind).toBe('binary');
        expect(localLarge.file.rawBytes).toBe(sixMiB);
        expect(localLarge.file.digest).toBeUndefined();
        const tailRead = await reader.run(
          'code-collab/v3-read',
          { ...route, handle: localLarge.file.handle, offset: sixMiB - 8, length: 8 },
          'local',
          target,
          { remote: false }
        );
        if (tailRead.status !== 'ok' || !('blocks' in tailRead)) {
          throw new Error('expected read ok ' + JSON.stringify(tailRead));
        }
        expect(Buffer.from(tailRead.blocks[0]!.data, 'base64').toString()).toBe('TAIL_MP4');

        // Remote unpaid fails closed with too_large; remote paid succeeds.
        expect(
          await reader.run(
            'code-collab/v3-query',
            { ...route, kind: 'file', path: 'clip.mp4', requireDigest: false },
            'remote-principal',
            target,
            { remote: true }
          )
        ).toMatchObject({ status: 'error', code: 'too_large' });

        paid = true;
        const remoteLarge = await reader.run(
          'code-collab/v3-query',
          { ...route, kind: 'file', path: 'clip.mp4', requireDigest: false },
          'remote-principal',
          target,
          { remote: true }
        );
        expect(remoteLarge).toMatchObject({
          status: 'ok',
          file: { kind: 'binary', rawBytes: sixMiB },
        });

        // > 100 MiB rejected even when paid and requireDigest: false.
        expect(
          await reader.run(
            'code-collab/v3-query',
            { ...route, kind: 'file', path: 'huge.bin', requireDigest: false },
            'remote-principal',
            target,
            { remote: true }
          )
        ).toMatchObject({ status: 'error', code: 'too_large' });

        // Diff with clean modified file reports coverage: complete.
        await writeFile(path.join(root, 'base.txt'), 'changed\n');
        await rm(path.join(root, 'clip.mp4'));
        await rm(path.join(root, 'huge.bin'));
        await rm(path.join(root, 'doc.pdf'));
        const cleanDiff = await reader.run(
          'code-collab/v3-diff',
          { ...route, source: { kind: 'current', scope: 'uncommitted' } },
          'local',
          target,
          { remote: false }
        );
        expect(cleanDiff).toMatchObject({ status: 'ok', coverage: 'complete' });
        expect('limitedReason' in cleanDiff ? cleanDiff.limitedReason : undefined).toBeUndefined();

        // Diff with a symlink entry that fails diffStamp marks coverage: limited with limitedReason.
        await symlink('base.txt', path.join(root, 'bad-link.txt'));
        const limitedDiff = await reader.run(
          'code-collab/v3-diff',
          { ...route, source: { kind: 'current', scope: 'uncommitted' } },
          'local',
          target,
          { remote: false }
        );
        expect(limitedDiff).toMatchObject({
          status: 'ok',
          coverage: 'limited',
          limitedReason: 'entry_read_failed',
        });
      } finally {
        reader.dispose();
      }
    });
  });
});
