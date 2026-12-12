import { worktreeGitLegacy } from './worktree/git-execution-legacy';
import { archiveProjectGroup } from './worktree/project-worktree-archive';
import { existsSync } from 'node:fs';
import { materializeProjectGroup } from './worktree/project-worktrees';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '@/utils/logger';
import {
  fixture,
  owner,
  projectRun,
  registerGitSeedCleanup,
  withRepo,
} from '../../tests/workspace-git-service-helpers';
registerGitSeedCleanup();
describe('WorkspaceGitService', () => {
  beforeEach(() => {
    // Exercise the fixture's native Git URLs, not the caller's transport rewrites,
    // repository pointers, hooks, or signing configuration. Service subprocesses
    // must see the same isolated environment as fixture setup.
    for (const key of Object.keys(process.env)) {
      if (/^(GIT_|SSH_|LODY_GIT_)/.test(key)) vi.stubEnv(key, undefined);
    }
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
  });

  afterEach(() => vi.unstubAllEnvs());

  it('publishes workspace totals even with an open PR and preserves them on unknown results', async () => {
    const { service, meta, workspaceDocument } = fixture();
    meta.set(owner, {
      pullRequests: [{ url: 'https://github.com/example/web/pull/1', status: 'open' }],
      diffStats: { allChange: { add: 0, del: 0 } },
    });
    const stats = { files: 2, allChange: { add: 4, del: 2 } };
    const expected = { allChange: { ...stats.allChange, files: 2 } };
    await service.publishDiffStats({ ownerSessionId: owner, allChangesDiffStats: stats });
    expect(meta.get(owner)).toMatchObject({ diffStats: expected });
    await service.publishDiffStats({ ownerSessionId: owner, allChangesDiffStats: null });
    expect(meta.get(owner)).toMatchObject({ diffStats: expected });
    const write = vi.spyOn(workspaceDocument.repo, 'upsertDocMeta');
    write.mockRejectedValueOnce(new Error('synthetic metadata failure'));
    const next = { files: 1, allChange: { add: 5, del: 3 } };
    await expect(
      service.publishDiffStats({ ownerSessionId: owner, allChangesDiffStats: next })
    ).rejects.toThrow('synthetic metadata failure');
    expect(meta.get(owner)).toMatchObject({ diffStats: expected });
    await service.publishDiffStats({ ownerSessionId: owner, allChangesDiffStats: next });
    expect(meta.get(owner)).toMatchObject({
      diffStats: { allChange: { add: 5, del: 3, files: 1 } },
    });
    await service.publishDiffStats({
      ownerSessionId: owner,
      allChangesDiffStats: { files: 3, allChange: null },
    });
    expect(meta.get(owner)?.diffStats).toEqual({ allChange: { add: 5, del: 3, files: 3 } });
  });

  it('identifies every failed project directory and preserves ready worktrees for retry', async () => {
    await withRepo(async (web, git) => {
      await git([
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'base',
      ]);
      const data = await realpath(await mkdtemp(join(tmpdir(), 'multi-git-group-')));
      vi.stubEnv('LODY_DATA_DIR', data);
      try {
        const { meta, workspaceDocument } = fixture();
        const run = projectRun();
        const missing = ['api', 'docs'];
        const root = (id: string) => (id === 'web' ? web : join(data, id));
        for (const [o, id] of ['web', 'api', 'worker', 'docs'].entries()) {
          if (id !== 'web') await git(['clone', web, root(id)]);
          run.members[id as keyof typeof run.members] = {
            o,
            src: { kind: 'local', machineId: 'machine' as never, localProjectId: id as never },
            placement: { kind: 'root', dir: id },
            path: id,
            base: missing.includes(id) ? `missing-${id}` : 'HEAD',
          };
        }
        meta.set(owner, { projectRun: run, machineId: 'machine' as never });
        const options = {
          sessionId: owner,
          machineId: 'machine',
          workspaceDocument,
          supportsAdditionalDirectories: true,
          logger: { debug() {}, info() {}, warn() {}, trace() {} } as unknown as Logger,
          resolveLocalRoot: async (id: string) => root(id),
          brokerAuth: async () => undefined,
          setup: async () => {},
        };
        const error = await materializeProjectGroup(options).catch((cause: unknown) => cause);
        if (!(error instanceof AggregateError)) throw error;
        expect(error.errors.map((cause: Error) => cause.message)).toEqual([
          expect.stringContaining('missing-api'),
          expect.stringContaining('missing-docs'),
        ]);
        expect(error.message).toMatch(/api: branch not found.*docs: branch not found/i);
        expect(error.message).not.toContain('missing-');
        const ready = Object.values(meta.get(owner)!.projectRun!.members).filter(
          (member) => member.branch
        );
        expect(ready.map((member) => member.path)).toEqual(['web', 'worker']);
        for (const id of missing) await git(['-C', root(id), 'branch', `missing-${id}`, 'HEAD']);
        const prepared = await materializeProjectGroup(options);
        expect(Object.values(prepared.run.members).every((member) => member.branch)).toBe(true);
        for (const member of ready) {
          expect(
            await git(['-C', join(prepared.workdir, member.path), 'branch', '--show-current'])
          ).toBe(member.branch + '\n');
        }
      } finally {
        await rm(data, { recursive: true, force: true });
      }
    });
  });

  it('reconciles group aggregates and preserves other owner fields', async () => {
    const { service, meta } = fixture();
    const run = projectRun();
    const [web, api] = Object.values(run.members);
    if (!web || !api) throw new Error('Expected two project members');
    web.diff = { add: 2, del: 1, files: 2 };
    api.diff = { add: 3, del: 0, files: 1 };
    meta.set(owner, {
      projectRun: run,
      branchName: 'feature/keep',
      diffStats: { allChange: { add: 0, del: 0 } },
    });
    await service.publishDiffStats({
      ownerSessionId: owner,
      allChangesDiffStats: { files: 3, allChange: { add: 5, del: 1 } },
      memberDiffStats: {
        web: { files: 2, allChange: web.diff },
        api: { files: 1, allChange: api.diff },
      },
    });
    expect(meta.get(owner)).toMatchObject({
      branchName: 'feature/keep',
      diffStats: { allChange: { add: 5, del: 1, files: 3 } },
    });
    expect(meta.get(owner)?.projectRun?.members).toEqual(run.members);
    await service.publishDiffStats({
      ownerSessionId: owner,
      allChangesDiffStats: null,
      memberDiffStats: { web: { files: 2, allChange: { add: 8, del: 2 } }, api: null },
    });
    expect(meta.get(owner)?.diffStats).toEqual({ allChange: { add: 5, del: 1, files: 3 } });
    expect(Object.values(meta.get(owner)?.projectRun?.members ?? {})[0]?.diff).toEqual({
      add: 8,
      del: 2,
      files: 2,
    });
  });

  it('publishes the group total when an unavailable non-Git directory Member has no comparison', async () => {
    const { service, meta } = fixture();
    const run = projectRun();
    run.members['docs' as keyof typeof run.members] = {
      o: 2,
      access: 'link',
      src: { kind: 'local', machineId: 'machine' as never, localProjectId: 'docs' as never },
      placement: { kind: 'root', dir: 'docs' },
      path: 'docs',
      base: 'main',
    };
    meta.set(owner, { projectRun: run, diffStats: { allChange: { add: 0, del: 0 } } });
    await service.publishDiffStats({
      ownerSessionId: owner,
      allChangesDiffStats: { files: 3, allChange: { add: 5, del: 1 } },
      memberDiffStats: {
        web: { files: 2, allChange: { add: 2, del: 1 } },
        api: { files: 1, allChange: { add: 3, del: 0 } },
      },
    });
    expect(meta.get(owner)?.diffStats).toEqual({ allChange: { add: 5, del: 1, files: 3 } });
    // A Git Member without a comparison still withholds the group total.
    await service.publishDiffStats({
      ownerSessionId: owner,
      allChangesDiffStats: { files: 4, allChange: { add: 9, del: 1 } },
      memberDiffStats: { web: { files: 2, allChange: { add: 2, del: 1 } } },
    });
    expect(meta.get(owner)?.diffStats).toEqual({ allChange: { add: 5, del: 1, files: 3 } });
  });

  it('does not publish a cancelled comparison queued behind another owner mutation', async () => {
    const { service, meta } = fixture();
    const previous = { allChange: { add: 4, del: 2 } };
    meta.set(owner, { diffStats: previous });
    let release: () => void = () => {
      throw new Error('Gate not initialized');
    };
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mutation = service.withOwnerMutation(owner, () => gate);
    const controller = new AbortController();
    const write = service.publishDiffStats({
      ownerSessionId: owner,
      allChangesDiffStats: { files: 1, allChange: { add: 1, del: 0 } },
      signal: controller.signal,
    });
    const cancelled = expect(write).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    release();
    await Promise.all([mutation, cancelled]);
    expect(meta.get(owner)).toMatchObject({ diffStats: previous });
  });

  it('probes working submodule configuration without fetching, writing config or exposing host paths', async () => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    await withRepo(async (root, git) => {
      await git(['remote', 'add', 'origin', 'git@github.com:acme/api.git']);
      expect(await worktreeGitLegacy.probeLocalProjectMember(root)).toEqual({
        isGit: true,
        repoFullName: 'acme/api',
        submodules: [],
      });
      const modules =
        '[submodule "quoted name"]\npath = deps/proto\nurl = ../proto.git\n[submodule "local"]\npath = local\nurl = /private/host/repo\n[include]\npath = /not-readable-or-needed\n';
      await writeFile(join(root, '.gitmodules'), modules);
      const config = await readFile(join(root, '.git/config'), 'utf8');
      expect(await worktreeGitLegacy.probeLocalProjectMember(root)).toEqual({
        isGit: true,
        repoFullName: 'acme/api',
        submodules: [
          { path: 'deps/proto', url: '../proto.git', repoFullName: 'acme/proto' },
          { path: 'local', url: '' },
        ],
      });
      expect(await readFile(join(root, '.git/config'), 'utf8')).toBe(config);
      expect(await readFile(join(root, '.gitmodules'), 'utf8')).toBe(modules);
      await rm(join(root, '.gitmodules'));
      await symlink(join(root, '.git/config'), join(root, '.gitmodules'));
      await expect(worktreeGitLegacy.probeLocalProjectMember(root)).rejects.toThrow();
    });
  });

  it.each([true, false])(
    'materializes and archives non-Git members without touching their source (additional=%s)',
    async (supportsAdditionalDirectories) => {
      await withRepo(async (web, git) => {
        await git([
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '--allow-empty',
          '-m',
          'base',
        ]);
        const data = await mkdtemp(join(tmpdir(), 'non-git-group-'));
        const docs = await mkdtemp(join(tmpdir(), 'non-git-docs-'));
        vi.stubEnv('LODY_DATA_DIR', data);
        await writeFile(join(docs, 'keep.txt'), 'original');
        const { meta, workspaceDocument } = fixture();
        const run = projectRun();
        for (const [id, member] of Object.entries(run.members)) {
          member.src = {
            kind: 'local',
            machineId: 'machine' as never,
            localProjectId: id as never,
          };
          member.base = 'HEAD';
        }
        meta.set(owner, { projectRun: run, machineId: 'machine' as never });
        const options = {
          sessionId: owner,
          machineId: 'machine',
          workspaceDocument,
          supportsAdditionalDirectories,
          logger: { debug() {}, info() {}, warn() {}, trace() {} } as unknown as Logger,
          resolveLocalRoot: async (id: string) => (id === 'web' ? web : docs),
          brokerAuth: async () => undefined,
          setup: async () => {},
        };
        try {
          const prepared = await materializeProjectGroup(options);
          const member = Object.values(prepared.run.members)[1]!;
          expect(member.access).toBe(supportsAdditionalDirectories ? 'additional' : 'link');
          expect(member.branch).toBeUndefined();
          expect(existsSync(join(prepared.workdir, 'api'))).toBe(!supportsAdditionalDirectories);
          meta.set(owner, { ...meta.get(owner), isArchived: true });
          await archiveProjectGroup({
            ...options,
            worktreePath: prepared.workdir,
            cleanup: async () => {},
          });
          expect(existsSync(prepared.workdir)).toBe(false);
          expect(await readFile(join(docs, 'keep.txt'), 'utf8')).toBe('original');
          expect(existsSync(join(docs, '.git'))).toBe(false);
        } finally {
          await rm(data, { recursive: true, force: true });
          await rm(docs, { recursive: true, force: true });
        }
      });
    },
    180_000
  );

  it('starts a local Project member from its fetched remote and reports the newer base', async () => {
    await withRepo(async (web, git) => {
      const commit = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit'];
      await git([...commit, '--allow-empty', '-m', 'base']);
      await git(['checkout', '-B', 'main']);
      const data = await mkdtemp(join(tmpdir(), 'local-fetch-group-'));
      const docs = await mkdtemp(join(tmpdir(), 'local-fetch-docs-'));
      const remote = join(data, 'remote.git');
      const teammate = join(data, 'teammate');
      vi.stubEnv('LODY_DATA_DIR', data);
      try {
        await git(['init', '--bare', '-b', 'main', remote]);
        await git(['remote', 'add', 'origin', remote]);
        await git(['push', '-u', 'origin', 'main']);
        await git(['clone', remote, teammate]);
        await git(['-C', teammate, ...commit, '--allow-empty', '-m', 'teammate']);
        await git(['-C', teammate, 'push', 'origin', 'main']);
        const pushed = (await git(['-C', teammate, 'rev-parse', 'HEAD'])).trim();

        const { meta, workspaceDocument } = fixture();
        const run = projectRun();
        for (const [id, member] of Object.entries(run.members)) {
          member.src = {
            kind: 'local',
            machineId: 'machine' as never,
            localProjectId: id as never,
          };
        }
        meta.set(owner, { projectRun: run, machineId: 'machine' as never });
        const warnings: string[] = [];
        const prepared = await materializeProjectGroup({
          sessionId: owner,
          machineId: 'machine',
          workspaceDocument,
          supportsAdditionalDirectories: true,
          logger: { debug() {}, info() {}, warn() {}, trace() {} } as unknown as Logger,
          resolveLocalRoot: async (id: string) => (id === 'web' ? web : docs),
          brokerAuth: async () => undefined,
          setup: async () => {},
          onAgentWarning: (warning) => warnings.push(warning.message),
        });

        const member = prepared.run.members['web' as keyof typeof prepared.run.members]!;
        expect(member.base).toBe('refs/remotes/origin/main');
        const head = await worktreeGitLegacy.run({
          cwd: join(prepared.workdir, 'web'),
          args: ['rev-parse', 'HEAD'],
        });
        expect(head).toBe(pushed);
        expect(warnings).toEqual([
          'web: Local main is 1 commit behind origin/main. The worktree starts from origin/main.',
        ]);
      } finally {
        await rm(data, { recursive: true, force: true });
        await rm(docs, { recursive: true, force: true });
      }
    });
  }, 180_000);
});
