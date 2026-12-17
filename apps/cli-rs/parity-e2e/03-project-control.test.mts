import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  createGitFixtureRepo,
  localProjectControl,
  startDaemon,
} from './harness.mts';

test('03.1 /project-control supports full browse, git, files, skills, worktree setup/cleanup, and removal lifecycle', async () => {
  const daemon = await startDaemon();
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const repoDir = createGitFixtureRepo(daemon.tmpRoot);

    const assertValid = (label: string, res: { status: number; json: any }) => {
      assert.equal(res.status, 200, `${label}: HTTP status must be 200`);
      assert.equal(
        localProjectControl.isLocalProjectControlResponse(res.json),
        true,
        `${label}: response failed isLocalProjectControlResponse: ${JSON.stringify(res.json)}`
      );
      assert.equal(res.json.ok, true, `${label}: expected ok=true, got ${JSON.stringify(res.json)}`);
      return res.json;
    };

    const roots = assertValid(
      'list-roots',
      await daemon.projectControl({ type: 'local-project/list-roots', machineId: mid })
    );
    assert.ok(typeof roots.result.homeDir === 'string' && roots.result.homeDir.length > 0);

    const createdDir = assertValid(
      'create-directory',
      await daemon.projectControl({
        type: 'local-project/create-directory',
        machineId: mid,
        workspaceId: wsId,
        parentPath: daemon.tmpRoot,
        name: 'created-sub',
      })
    );
    assert.ok(fs.existsSync(createdDir.result.path));

    const browsed = assertValid(
      'browse-dir',
      await daemon.projectControl({
        type: 'local-project/browse-dir',
        machineId: mid,
        workspaceId: wsId,
        absolutePath: daemon.tmpRoot,
      })
    );
    assert.ok(browsed.result.entries.some((e: any) => e.name === 'sample-repo'));

    const prepared = assertValid(
      'prepare-add',
      await daemon.projectControl({
        type: 'local-project/prepare-add',
        machineId: mid,
        workspaceId: wsId,
        rootPath: repoDir,
        inspect: true,
      })
    );
    assert.equal(prepared.result.alreadyRegistered, false);
    assert.equal(prepared.result.inspection?.isGit, true);

    const added = assertValid(
      'add',
      await daemon.projectControl({
        type: 'local-project/add',
        machineId: mid,
        rootPath: repoDir,
        workspace: wsId,
      })
    );
    const localProjectId: string = added.result.localProjectId;
    assert.ok(localProjectId);

    const listed = assertValid(
      'list',
      await daemon.projectControl({ type: 'local-project/list', machineId: mid })
    );
    const allProjects = listed.result.workspaces.flatMap((w: any) => w.projects ?? []);
    assert.ok(allProjects.some((p: any) => p.localProjectId === localProjectId));

    const gitState = assertValid(
      'git-state',
      await daemon.projectControl({
        type: 'local-project/git-state',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
      })
    );
    assert.equal(gitState.result.git, true);
    assert.equal(gitState.result.currentBranch, 'main');

    const branches = assertValid(
      'list-branches',
      await daemon.projectControl({
        type: 'local-project/list-branches',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
      })
    );
    assert.ok(branches.result.branches.includes('feature/parity'));

    const checkedOut = assertValid(
      'checkout-branch',
      await daemon.projectControl({
        type: 'local-project/checkout-branch',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
        branchName: 'feature/parity',
      })
    );
    assert.equal(checkedOut.result.success, true);
    assert.equal(checkedOut.result.currentBranch, 'feature/parity');

    const files = assertValid(
      'list-files',
      await daemon.projectControl({
        type: 'local-project/list-files',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
      })
    );
    assert.ok(files.result.paths.includes('src/hello.ts'));

    const searched = assertValid(
      'search-files',
      await daemon.projectControl({
        type: 'local-project/search-files',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
        query: 'hello',
      })
    );
    assert.ok(searched.result.paths.includes('src/hello.ts'));

    const dirList = assertValid(
      'list-dir',
      await daemon.projectControl({
        type: 'local-project/list-dir',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
        relativePath: 'src',
      })
    );
    assert.ok(dirList.result.entries.some((e: any) => e.name === 'hello.ts'));

    const readFile = assertValid(
      'read-file',
      await daemon.projectControl({
        type: 'local-project/read-file',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
        relativePath: 'src/hello.ts',
      })
    );
    assert.ok(readFile.result.content.includes('hello-parity'));

    const skills = assertValid(
      'list-skills',
      await daemon.projectControl({
        type: 'local-project/list-skills',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
        skillDirs: ['.agents/skills'],
      })
    );
    assert.ok(skills.result.groups.some((g: any) => g.skills.some((s: any) => s.name === 'demo-skill')));

    assertValid(
      'list-global-skills',
      await daemon.projectControl({
        type: 'local-project/list-global-skills',
        machineId: mid,
        workspaceId: wsId,
      })
    );

    assertValid(
      'set-worktree-setup',
      await daemon.projectControl({
        type: 'local-project/set-worktree-setup',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
        config: { scripts: { bash: 'echo setup-ok' }, timeoutMs: 30_000 },
      })
    );
    const gotSetup = assertValid(
      'get-worktree-setup',
      await daemon.projectControl({
        type: 'local-project/get-worktree-setup',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
      })
    );
    assert.equal(gotSetup.result?.scripts?.bash, 'echo setup-ok');

    assertValid(
      'set-worktree-cleanup',
      await daemon.projectControl({
        type: 'local-project/set-worktree-cleanup',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
        config: { scripts: { bash: 'echo cleanup-ok' }, timeoutMs: 30_000 },
      })
    );
    const gotCleanup = assertValid(
      'get-worktree-cleanup',
      await daemon.projectControl({
        type: 'local-project/get-worktree-cleanup',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
      })
    );
    assert.equal(gotCleanup.result?.scripts?.bash, 'echo cleanup-ok');

    const preflight = assertValid(
      'removal-preflight',
      await daemon.projectControl({
        type: 'local-project/removal-preflight',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
      })
    );
    assert.ok(Array.isArray(preflight.result.clean));

    assertValid(
      'delete',
      await daemon.projectControl({
        type: 'local-project/delete',
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
      })
    );

    const listedAfter = assertValid(
      'list-after-delete',
      await daemon.projectControl({ type: 'local-project/list', machineId: mid })
    );
    const afterProjects = listedAfter.result.workspaces.flatMap((w: any) => w.projects ?? []);
    assert.equal(afterProjects.some((p: any) => p.localProjectId === localProjectId), false);
  } finally {
    await daemon.stop();
  }
});
