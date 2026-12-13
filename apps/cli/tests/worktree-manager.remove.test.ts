import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { RepoId, SessionId } from '@lody/shared';
import { WorktreeManager } from '../src/session/worktree/worktree-manager';
import {
  createLocalRepo,
  createRemoteRepo,
  gitCommit,
  runGit,
  toFileUrl,
  useWorktreeManagerTestFixture,
} from './worktree-manager-test-helpers';

describe('WorktreeManager', () => {
  let testDir: string;
  let repoId: RepoId;
  let manager: WorktreeManager;

  useWorktreeManagerTestFixture((fixture) => {
    ({ testDir, repoId, manager } = fixture);
  });

  describe('removeWorktree', () => {
    it('should remove an existing worktree', async () => {
      await manager.ensureRepo();

      const sessionId = 'remove01-session-remove' as SessionId;
      const info = await manager.createWorktree(sessionId);

      expect(fs.existsSync(info.hostPath)).toBe(true);

      await manager.removeWorktree(sessionId, true);

      expect(fs.existsSync(info.hostPath)).toBe(false);
    });

    it('keeps the session branch when preserveBranch is requested', async () => {
      await manager.ensureRepo();

      const sessionId = 'remove02-preserve-branch' as SessionId;
      const info = await manager.createWorktree(sessionId);
      // @ts-expect-error - accessing private property for testing
      const bareGitDir: string = manager.bareGitDir;

      await manager.removeWorktree(sessionId, true, undefined, { preserveBranch: true });

      expect(fs.existsSync(info.hostPath)).toBe(false);
      expect(runGit(bareGitDir, ['branch', '--list', info.branch])).toContain(info.branch);
    });

    it('should remove a worktree when the worktrees root resolves through a symlink', async () => {
      const realRoot = path.join(testDir, 'real-root');
      const linkRoot = path.join(testDir, 'link-root');
      fs.mkdirSync(realRoot, { recursive: true });
      try {
        fs.symlinkSync(realRoot, linkRoot, 'dir');
      } catch {
        return;
      }
      const linkedRepoDir = path.join(linkRoot, repoId);
      const linkedWorktreesDir = path.join(linkedRepoDir, 'worktrees');

      // @ts-expect-error - accessing private property for testing
      manager.baseDir = linkRoot;
      // @ts-expect-error - accessing private property for testing
      manager.repoDir = linkedRepoDir;
      // @ts-expect-error - accessing private property for testing
      manager.bareGitDir = path.join(linkedRepoDir, 'bare.git');
      // @ts-expect-error - accessing private property for testing
      manager.worktreesDir = linkedWorktreesDir;
      // @ts-expect-error - accessing private property for testing
      manager.cacheDir = path.join(linkedRepoDir, 'cache');

      await manager.ensureRepo();

      const sessionId = 'symlink1-session-remove' as SessionId;
      const info = await manager.createWorktree(sessionId);

      expect(info.hostPath).toBe(path.join(fs.realpathSync.native(linkedWorktreesDir), sessionId));

      await manager.removeWorktree(sessionId, true);

      expect(fs.existsSync(info.hostPath)).toBe(false);
    });

    it('should succeed for non-existent worktree', async () => {
      await manager.ensureRepo();

      await manager.removeWorktree('nonexistent' as SessionId, true);
    });

    it('should fail for dirty worktree without force', async () => {
      await manager.ensureRepo();

      const sessionId = 'dirty001-session-dirty' as SessionId;
      const info = await manager.createWorktree(sessionId);

      fs.writeFileSync(path.join(info.hostPath, 'dirty.txt'), 'dirty content');

      await expect(manager.removeWorktree(sessionId, false)).rejects.toThrow(/uncommitted changes/);

      await manager.removeWorktree(sessionId, true);
      expect(fs.existsSync(info.hostPath)).toBe(false);
    });

    it('should delete a preserved renamed branch after the worktree was already archived', async () => {
      await manager.ensureRepo();

      const sessionId = 'delete001-session-archived' as SessionId;
      const info = await manager.createWorktree(sessionId);
      fs.writeFileSync(path.join(info.hostPath, 'notes.txt'), 'backup\n', 'utf8');

      const renamedBranch = 'feat/archive-delete-test';
      await manager.renameBranch(sessionId, renamedBranch);
      await manager.archiveWorktree(sessionId);

      await manager.removeWorktree(sessionId, true, renamedBranch);

      // @ts-expect-error - accessing private property for testing
      await expect(
        manager.runGit(['show-ref', '--verify', `refs/heads/${renamedBranch}`], manager.bareGitDir)
      ).rejects.toThrow();
    });

    it('should preserve a legacy reused non-default base branch when removing the worktree', async () => {
      const { sourceDir, remoteBareDir } = createRemoteRepo(testDir, 'main');
      manager.updateRepoUrl(toFileUrl(remoteBareDir));

      runGit(sourceDir, ['checkout', '-b', 'feature/preserve-on-delete']);
      fs.writeFileSync(path.join(sourceDir, 'preserve.txt'), 'preserve\n', 'utf8');
      gitCommit(sourceDir, 'preserve');
      runGit(sourceDir, ['push', '-u', 'origin', 'feature/preserve-on-delete']);
      runGit(sourceDir, ['checkout', 'main']);

      const sessionId = 'preserve1-session-base-branch' as SessionId;
      await manager.ensureRepo();
      // Model a worktree created by an older Lody version, which attached the
      // session directly to the selected non-default base branch.
      const worktreePath = manager.getWorktreeHostPath(sessionId);
      // @ts-expect-error - accessing private property for testing
      runGit(manager.bareGitDir, ['worktree', 'add', worktreePath, 'feature/preserve-on-delete']);

      await manager.removeWorktree(sessionId, true, 'feature/preserve-on-delete', {
        baseBranchName: 'feature/preserve-on-delete',
      });

      expect(fs.existsSync(worktreePath)).toBe(false);
      // @ts-expect-error - accessing private property for testing
      await expect(
        manager.runGit(
          ['show-ref', '--verify', 'refs/heads/feature/preserve-on-delete'],
          manager.bareGitDir
        )
      ).resolves.toBeTruthy();
    });

    it('should keep dirty shared-local worktrees unless force is requested', async () => {
      const sourceDir = createLocalRepo(testDir);
      manager.updateSource({
        kind: 'local-shared',
        originalRootPath: sourceDir,
      });

      const sessionId = 'local002-session-dirty' as SessionId;
      const info = await manager.createWorktree(sessionId);
      fs.writeFileSync(path.join(info.hostPath, 'dirty.txt'), 'dirty\n', 'utf8');

      await expect(manager.removeWorktree(sessionId, false, info.branch)).rejects.toThrow(
        /uncommitted changes/
      );
      expect(fs.existsSync(info.hostPath)).toBe(true);

      await manager.removeWorktree(sessionId, true, info.branch);
      expect(fs.existsSync(info.hostPath)).toBe(false);
    });

    it('should preserve non-lody branches for shared-local worktrees', async () => {
      const sourceDir = createLocalRepo(testDir);
      manager.updateSource({
        kind: 'local-shared',
        originalRootPath: sourceDir,
      });

      const sessionId = 'local003-session-user-branch' as SessionId;
      const info = await manager.createWorktree(sessionId);
      const userBranch = 'feature/user-owned';
      await manager.renameBranch(sessionId, userBranch);

      await manager.removeWorktree(sessionId, true, userBranch);

      expect(fs.existsSync(info.hostPath)).toBe(false);
      expect(runGit(sourceDir, ['show-ref', '--verify', `refs/heads/${userBranch}`])).toBeTruthy();
    });
  });

  describe('archiveWorktree', () => {
    it('should commit non-ignored changes, remove the worktree, and restore from a renamed branch', async () => {
      await manager.ensureRepo();

      const sessionId = 'archive01-session-restore' as SessionId;
      const info = await manager.createWorktree(sessionId);

      fs.writeFileSync(path.join(info.hostPath, '.gitignore'), 'dist/\n', 'utf8');
      gitCommit(info.hostPath, 'add ignore rules');

      const renamedBranch = 'feat/archive-backup-restore';
      await manager.renameBranch(sessionId, renamedBranch);

      fs.writeFileSync(path.join(info.hostPath, 'README.md'), '# archived\n', 'utf8');
      fs.writeFileSync(path.join(info.hostPath, 'notes.txt'), 'keep me\n', 'utf8');
      fs.mkdirSync(path.join(info.hostPath, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(info.hostPath, 'dist', 'bundle.js'), 'ignore me\n', 'utf8');

      const archiveResult = await manager.archiveWorktree(sessionId);

      expect(archiveResult.backupCommitCreated).toBe(true);
      expect(archiveResult.branchName).toBe(renamedBranch);
      expect(fs.existsSync(info.hostPath)).toBe(false);

      // @ts-expect-error - accessing private property for testing
      const archiveCommitMessage = await manager.runGit(
        ['log', '-1', '--pretty=%s', renamedBranch],
        manager.bareGitDir
      );
      expect(archiveCommitMessage).toBe(
        `chore: archive backup for session ${sessionId.slice(0, 8)}`
      );

      const restored = await manager.createWorktree(sessionId, undefined, renamedBranch);
      expect(restored.branch).toBe(renamedBranch);
      expect(fs.readFileSync(path.join(restored.hostPath, 'README.md'), 'utf8')).toBe(
        '# archived\n'
      );
      expect(fs.readFileSync(path.join(restored.hostPath, 'notes.txt'), 'utf8')).toBe('keep me\n');
      expect(fs.existsSync(path.join(restored.hostPath, 'dist', 'bundle.js'))).toBe(false);
    });

    it('dissociates sibling submodule alternates before removing a worktree (both shared clone and reference layouts)', async () => {
      const subContainer = path.join(testDir, 'sub-origin');
      fs.mkdirSync(subContainer);
      const subOrigin = createLocalRepo(subContainer);
      const subHead = runGit(subOrigin, ['rev-parse', 'HEAD']);
      const { sourceDir, remoteBareDir } = createRemoteRepo(testDir, 'main');
      runGit(sourceDir, [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        subOrigin,
        'lody-oss',
      ]);
      gitCommit(sourceDir, 'add submodule');
      runGit(sourceDir, ['push', 'origin', 'main']);

      manager.updateRepoUrl(toFileUrl(remoteBareDir));
      const donorSession = 'donor001-session-gc' as SessionId;
      const sharedBorrowerSession = 'borrow01-shared-clone' as SessionId;
      const refBorrowerSession = 'borrow02-ref-submodule' as SessionId;

      const donor = await manager.createWorktree(donorSession, 'main');
      runGit(donor.hostPath, [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'update',
        '--init',
        'lody-oss',
      ]);

      const sharedBorrower = await manager.createWorktree(sharedBorrowerSession, 'main');
      const sharedSubPath = path.join(sharedBorrower.hostPath, 'lody-oss');
      fs.rmSync(sharedSubPath, { recursive: true, force: true });
      runGit(sharedBorrower.hostPath, [
        'clone',
        '--shared',
        '--no-checkout',
        path.join(donor.hostPath, 'lody-oss'),
        'lody-oss',
      ]);
      runGit(sharedSubPath, ['switch', '--detach', subHead]);
      fs.writeFileSync(path.join(sharedSubPath, 'local-edit.txt'), 'keep uncommitted work\n');
      const sharedAlternates = path.join(sharedSubPath, '.git', 'objects', 'info', 'alternates');
      expect(fs.existsSync(sharedAlternates)).toBe(true);

      const refBorrower = await manager.createWorktree(refBorrowerSession, 'main');
      runGit(refBorrower.hostPath, [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'update',
        '--init',
        '--reference',
        path.join(donor.hostPath, 'lody-oss'),
        'lody-oss',
      ]);
      const refSubGitDir = path.resolve(
        refBorrower.hostPath,
        'lody-oss',
        runGit(path.join(refBorrower.hostPath, 'lody-oss'), ['rev-parse', '--git-dir'])
      );
      const refAlternates = path.join(refSubGitDir, 'objects', 'info', 'alternates');
      const extraAlternateDir = path.join(testDir, 'extra-objects');
      fs.mkdirSync(extraAlternateDir, { recursive: true });
      fs.appendFileSync(refAlternates, `${extraAlternateDir}\n`);

      await manager.archiveWorktree(donorSession);
      expect(fs.existsSync(donor.hostPath)).toBe(false);

      expect(fs.existsSync(sharedAlternates)).toBe(false);
      expect(runGit(sharedSubPath, ['rev-parse', 'HEAD'])).toBe(subHead);
      expect(runGit(sharedSubPath, ['fsck', '--full', '--no-progress'])).toBe('');
      expect(runGit(sharedBorrower.hostPath, ['status', '--porcelain'])).toContain('lody-oss');
      expect(fs.readFileSync(path.join(sharedSubPath, 'local-edit.txt'), 'utf8')).toBe(
        'keep uncommitted work\n'
      );
      expect((await manager.createWorktree(sharedBorrowerSession, 'main')).headSha).toBe(
        sharedBorrower.headSha
      );

      expect(fs.readFileSync(refAlternates, 'utf8').trim()).toBe(extraAlternateDir);
      expect(runGit(path.join(refBorrower.hostPath, 'lody-oss'), ['rev-parse', 'HEAD'])).toBe(
        subHead
      );
      expect(runGit(refBorrower.hostPath, ['status', '--porcelain'])).toBe('');
    });

    it('isolates unreadable siblings and ignores gitdir pointers escaping the repository during removal', async () => {
      const subContainer = path.join(testDir, 'sub-origin-sec');
      fs.mkdirSync(subContainer);
      const subOrigin = createLocalRepo(subContainer);
      const { sourceDir, remoteBareDir } = createRemoteRepo(testDir, 'main');
      runGit(sourceDir, [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        subOrigin,
        'lody-oss',
      ]);
      gitCommit(sourceDir, 'add submodule');
      runGit(sourceDir, ['push', 'origin', 'main']);

      manager.updateRepoUrl(toFileUrl(remoteBareDir));
      const donorSession = 'donor002-sec-gc' as SessionId;
      const escapedSiblingSession = 'escape01-sec-sibling' as SessionId;

      const donor = await manager.createWorktree(donorSession, 'main');
      runGit(donor.hostPath, [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'update',
        '--init',
        'lody-oss',
      ]);
      const donorSubObjects = path.join(
        path.resolve(
          donor.hostPath,
          'lody-oss',
          runGit(path.join(donor.hostPath, 'lody-oss'), ['rev-parse', '--git-dir'])
        ),
        'objects'
      );

      const externalContainer = path.join(testDir, 'external-repo');
      fs.mkdirSync(externalContainer);
      const externalRepo = createLocalRepo(externalContainer);
      const externalAlternates = path.join(externalRepo, '.git', 'objects', 'info', 'alternates');
      fs.mkdirSync(path.dirname(externalAlternates), { recursive: true });
      fs.writeFileSync(externalAlternates, `${donorSubObjects}\n`);

      const sibling = await manager.createWorktree(escapedSiblingSession, 'main');
      const siblingSubDir = path.join(sibling.hostPath, 'lody-oss');
      fs.mkdirSync(siblingSubDir, { recursive: true });
      fs.writeFileSync(
        path.join(siblingSubDir, '.git'),
        `gitdir: ${path.join(externalRepo, '.git')}\n`
      );

      const unreadableSibling = path.join(path.dirname(donor.hostPath), 'unreadable-sibling');
      fs.mkdirSync(unreadableSibling, { recursive: true });
      fs.writeFileSync(path.join(unreadableSibling, '.gitmodules'), '[submodule "x"]\npath = x\n');
      fs.chmodSync(path.join(unreadableSibling, '.gitmodules'), 0o000);
      try {
        await manager.archiveWorktree(donorSession);
        expect(fs.existsSync(donor.hostPath)).toBe(false);
        expect(fs.readFileSync(externalAlternates, 'utf8')).toBe(`${donorSubObjects}\n`);
      } finally {
        fs.chmodSync(path.join(unreadableSibling, '.gitmodules'), 0o644);
      }
    });
  });
});
