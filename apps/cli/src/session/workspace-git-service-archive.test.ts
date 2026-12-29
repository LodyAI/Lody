import { archiveProjectGroup } from './worktree/project-worktree-archive';
import { existsSync } from 'node:fs';
import { materializeProjectGroup, projectGroupDirectory } from './worktree/project-worktrees';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  owner,
  registerGitSeedCleanup,
  withLocalSubmoduleGroup,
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

  it('leaves unselected submodules uninitialized and supports on-demand initialization and archive/restore', async () => {
    await withLocalSubmoduleGroup(false, async ({ directory, web, api, options, meta, git }) => {
      await git(web, ['config', '-f', '.gitmodules', 'submodule.stale.path', 'deps/stale']);
      await git(web, [
        'config',
        '-f',
        '.gitmodules',
        'submodule.stale.url',
        'file:///nonexistent-stale-submodule',
      ]);
      await git(web, ['commit', '-am', 'stale submodule metadata']);
      vi.stubEnv(
        'GIT_CONFIG_KEY_0',
        `url.${pathToFileURL(join(directory, 'unavailable')).href}.insteadOf`
      );

      const prepared = await materializeProjectGroup(options);
      expect(existsSync(join(prepared.workdir, 'web/deps/api/.git'))).toBe(false);
      expect(existsSync(join(prepared.workdir, 'web/deps/api/readme'))).toBe(false);
      expect(existsSync(join(prepared.workdir, 'web/deps/stale'))).toBe(false);

      meta.set(owner, { ...meta.get(owner), isArchived: true });
      await archiveProjectGroup({
        ...options,
        worktreePath: prepared.workdir,
        cleanup: async () => {},
      });
      expect(existsSync(prepared.workdir)).toBe(false);

      meta.set(owner, { ...meta.get(owner), isArchived: false });
      const restored = await materializeProjectGroup(options);
      expect(existsSync(join(restored.workdir, 'web/deps/api/.git'))).toBe(false);

      vi.stubEnv('GIT_CONFIG_KEY_0', `url.${pathToFileURL(api).href}.insteadOf`);
      await git(join(restored.workdir, 'web'), ['submodule', 'update', '--init', '--', 'deps/api']);
      expect(await readFile(join(restored.workdir, 'web/deps/api/readme'), 'utf8')).toBe(
        'original'
      );

      meta.set(owner, { ...meta.get(owner), isArchived: true });
      await archiveProjectGroup({
        ...options,
        worktreePath: restored.workdir,
        cleanup: async () => {},
      });
      expect(existsSync(restored.workdir)).toBe(false);
    });
  }, 180_000);

  it('preserves unsaved commits in an agent-initialized unselected submodule and deinitializes clean nested unselected submodules on archive', async () => {
    await withLocalSubmoduleGroup(true, async ({ directory, web, api, options, meta, git }) => {
      const leaf = join(directory, 'leaf');
      await mkdir(leaf);
      await git(leaf, ['init', '-b', 'main']);
      await writeFile(join(leaf, 'payload'), 'nested objects');
      await git(leaf, ['add', '.']);
      await git(leaf, ['commit', '-m', 'leaf']);
      await git(api, ['submodule', 'add', pathToFileURL(leaf).href, 'nested/leaf']);
      await git(api, ['commit', '-am', 'nested module']);

      const source = join(web, 'deps/api');
      await git(source, ['fetch']);
      await git(source, ['checkout', (await git(api, ['rev-parse', 'HEAD'])).trim()]);
      await git(web, ['commit', '-am', 'advance gitlink']);

      const prepared = await materializeProjectGroup(options);
      const apiWorktree = join(prepared.workdir, 'web/deps/api');
      expect(existsSync(join(apiWorktree, '.git'))).toBe(true);
      expect(existsSync(join(apiWorktree, 'nested/leaf/.git'))).toBe(false);

      await git(apiWorktree, ['submodule', 'update', '--init', '--', 'nested/leaf']);
      expect(await readFile(join(apiWorktree, 'nested/leaf/payload'), 'utf8')).toBe(
        'nested objects'
      );
      const recordedLeaf = (
        await git(join(apiWorktree, 'nested/leaf'), ['rev-parse', 'HEAD'])
      ).trim();
      await writeFile(join(apiWorktree, 'nested/leaf/extra.txt'), 'unsaved work');
      await git(join(apiWorktree, 'nested/leaf'), ['add', 'extra.txt']);
      await git(join(apiWorktree, 'nested/leaf'), ['commit', '-m', 'unselected commit']);

      meta.set(owner, { ...meta.get(owner), isArchived: true });
      await expect(
        archiveProjectGroup({
          ...options,
          worktreePath: prepared.workdir,
          cleanup: async () => {},
        })
      ).rejects.toThrow(/unsaved commits/);
      expect(existsSync(prepared.workdir)).toBe(true);
      expect(await readFile(join(apiWorktree, 'nested/leaf/extra.txt'), 'utf8')).toBe(
        'unsaved work'
      );

      await git(join(apiWorktree, 'nested/leaf'), ['reset', '--hard', recordedLeaf]);
      await archiveProjectGroup({
        ...options,
        worktreePath: prepared.workdir,
        cleanup: async () => {},
      });
      expect(existsSync(prepared.workdir)).toBe(false);

      meta.set(owner, { ...meta.get(owner), isArchived: false });
      const restored = await materializeProjectGroup(options);
      expect(existsSync(join(restored.workdir, 'web/deps/api/.git'))).toBe(true);
      expect(existsSync(join(restored.workdir, 'web/deps/api/nested/leaf/.git'))).toBe(false);
    });
  }, 180_000);

  it.each(['linked-worktree', 'shallow'])(
    'materializes a local member backed by a %s without using it as an object reference',
    async (layout) => {
      await withLocalSubmoduleGroup(true, async ({ directory, api, roots, options, git }) => {
        const reference = join(directory, 'reference');
        if (layout === 'linked-worktree')
          await git(api, ['worktree', 'add', '-b', 'local-copy', reference]);
        else {
          await git(directory, ['clone', '--depth', '1', pathToFileURL(api).href, reference]);
          await git(reference, ['remote', 'set-url', 'origin', 'git@github.com:example/api.git']);
        }
        roots.api = reference;
        const sourceHead = (await git(reference, ['rev-parse', 'HEAD'])).trim();

        const prepared = await materializeProjectGroup(options);

        expect(await readFile(join(prepared.workdir, 'web/deps/api/readme'), 'utf8')).toBe(
          'original'
        );
        expect((await git(reference, ['rev-parse', 'HEAD'])).trim()).toBe(sourceHead);
        expect((await git(reference, ['rev-parse', '--is-shallow-repository'])).trim()).toBe(
          layout === 'shallow' ? 'true' : 'false'
        );
      });
    },
    180_000
  );

  it.each(['empty', 'missing'])(
    'archives a failed submodule clone with a %s member directory and preserves completed work',
    async (state) => {
      await withLocalSubmoduleGroup(
        true,
        async ({ directory, web, api, run, options, meta, git }) => {
          vi.stubEnv(
            'GIT_CONFIG_KEY_0',
            `url.${pathToFileURL(join(directory, 'unavailable')).href}.insteadOf`
          );
          await expect(materializeProjectGroup(options)).rejects.toThrow(/clone|repository/i);
          const root = join(projectGroupDirectory(run), 'worktrees', owner);
          const parent = join(root, 'web');
          const member = join(parent, 'deps/api');
          await rm(member, { recursive: true, force: true });
          if (state === 'empty') await mkdir(member, { recursive: true });
          await writeFile(join(parent, 'saved.txt'), 'completed before archive');
          const sourceHead = (await git(web, ['rev-parse', 'HEAD'])).trim();
          const childBranches = await git(api, [
            'for-each-ref',
            '--format=%(refname) %(objectname)',
            'refs/heads/',
          ]);
          meta.set(owner, { ...meta.get(owner), isArchived: true });

          await archiveProjectGroup({ ...options, worktreePath: root, cleanup: async () => {} });

          expect(existsSync(root)).toBe(false);
          const saved = Object.values(meta.get(owner)!.projectRun!.members)[0]!.branch;
          if (!saved) throw new Error('Archived parent branch was not recorded');
          expect((await git(web, ['show', `${saved}:saved.txt`])).trim()).toBe(
            'completed before archive'
          );
          expect((await git(web, ['rev-parse', 'HEAD'])).trim()).toBe(sourceHead);
          expect(await readFile(join(web, 'readme'), 'utf8')).toBe('original');
          expect(existsSync(join(web, 'saved.txt'))).toBe(false);
          expect(
            await git(api, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'])
          ).toBe(childBranches);
          expect(await git(web, ['ls-tree', saved, '--', 'deps/api'])).toMatch(/^160000 commit /);
          vi.stubEnv('GIT_CONFIG_KEY_0', `url.${pathToFileURL(api).href}.insteadOf`);
          meta.set(owner, { ...meta.get(owner), isArchived: false });
          const restored = await materializeProjectGroup(options);
          expect(await readFile(join(restored.workdir, 'web/saved.txt'), 'utf8')).toBe(
            'completed before archive'
          );
          expect(await readFile(join(restored.workdir, 'web/deps/api/readme'), 'utf8')).toBe(
            'original'
          );
          expect(existsSync(join(restored.workdir, 'web/deps/api/.git'))).toBe(true);
        }
      );
    },
    180_000
  );
});
