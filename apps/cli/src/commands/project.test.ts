import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalProjectControlRequest, LocalProjectId } from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import {
  handleLocalProjectWorktreeConfigRequest,
  isLocalProjectWorktreeConfigRequest,
  readLocalProjectWorktreeCleanup,
  writeLocalProjectWorktreeCleanup,
} from '@/session/worktree/worktree-setup-config-store';

const fixture = vi.hoisted(() => ({
  output: undefined as unknown,
  root: '',
  duplicate: false,
  denied: false,
}));
const projectId = 'local-project-example' as LocalProjectId;

vi.mock('@/lib/command-runtime', () => ({
  runOneShotCommand: async (_name: string, _options: unknown, run: () => Promise<void>) => run(),
  printJson: (value: unknown) => {
    fixture.output = value;
  },
}));
vi.mock('@/lib/resource-discovery-runtime', () => ({}));
vi.mock('@/lib/cli-platform', () => ({ getCliPlatformKind: () => 'local' }));
vi.mock('@/lib/local-workspace-catalog', () => ({
  makeLocalWorkspaceCatalog: () => ({
    read: () => Effect.succeed({ machine: { machineId: 'this-machine' } }),
  }),
}));
vi.mock('@/lib/local-project-control-client', () => ({
  sendLocalProjectControl: async (request: LocalProjectControlRequest) => {
    const rust = request.machineId === 'rust-machine';
    if (!rust && request.machineId !== 'this-machine') throw new Error('Wrong machine');
    if (request.type === 'local-project/list') {
      let workspaces = fixture.duplicate ? ['ws', 'lw_other'] : ['ws'];
      if (rust && 'workspace' in request && request.workspace === 'lw_demo') {
        workspaces = ['lw_demo'];
      } else if ('workspace' in request) {
        throw new Error('Unexpected workspace selector');
      }
      return {
        ok: true,
        type: request.type,
        result: {
          workspaces: workspaces.map((workspaceId) => ({
            workspaceId,
            workspaceName: 'Workspace',
            projects: [{ localProjectId: projectId, name: 'demo', rootPath: fixture.root }],
          })),
        },
      };
    }
    if (
      !isLocalProjectWorktreeConfigRequest(request) ||
      request.workspaceId !== (rust ? 'lw_demo' : 'ws') ||
      request.localProjectId !== projectId ||
      request.requestedByUserId !== undefined
    )
      throw new Error('Unexpected control request');
    if (fixture.denied && request.type === 'local-project/get-worktree-cleanup') {
      return {
        ok: false,
        type: request.type,
        error: 'permission_denied',
        message: 'Access denied',
      };
    }
    return handleLocalProjectWorktreeConfigRequest(request);
  },
}));

let projectCommand: typeof import('./project').projectCommand;

async function worktree(...args: string[]) {
  fixture.output = undefined;
  for (const command of projectCommand.commands) command.exitOverride();
  await projectCommand.exitOverride().parseAsync(['worktree', ...args, '--json'], { from: 'user' });
  return fixture.output;
}

async function listProjects(workspace: string) {
  let output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += chunk;
    return true;
  });
  await projectCommand.parseAsync(['list', '--workspace', workspace, '--json'], { from: 'user' });
  return JSON.parse(output);
}

describe('project worktree', () => {
  beforeEach(async () => {
    fixture.root = await mkdtemp(path.join(tmpdir(), 'lody-project-'));
    vi.stubEnv('LODY_DATA_DIR', fixture.root);
    expect(getLodyDataDir()).toBe(fixture.root);
    vi.resetModules(); // Commander keeps parsed workspace options on the command instance.
    projectCommand = (await import('./project')).projectCommand;
  });
  afterEach(async () => {
    fixture.duplicate = false;
    fixture.denied = false;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(fixture.root, { recursive: true, force: true });
  });

  it('restricts the TypeScript daemon list to the requested local workspace', async () => {
    fixture.duplicate = true;
    expect(await listProjects('lw_other')).toMatchObject({
      result: { workspaces: [{ workspaceId: 'lw_other' }] },
    });
  });

  it('uses the Rust daemon machine and selected workspace for project listing and script lookup', async () => {
    const rustIpc = await import('@/lib/rust-local-session-ipc');
    vi.spyOn(rustIpc, 'resolveRustLocalControlTarget').mockImplementation(async (workspace) =>
      workspace === 'lw_demo'
        ? { machineId: 'rust-machine', workspaceId: workspace, controlSocketPath: '/test' }
        : null
    );
    expect(await listProjects('lw_demo')).toMatchObject({
      result: { workspaces: [{ workspaceId: 'lw_demo' }] },
    });
    await writeLocalProjectWorktreeCleanup(projectId, { scripts: { bash: 'echo done' } });
    expect(
      await worktree('get', projectId, 'cleanup', '--shell', 'bash', '--workspace', 'lw_demo')
    ).toMatchObject({ workspaceId: 'lw_demo', script: 'echo done' });
  });

  it('reads only the selected local script through the daemon', async () => {
    await writeLocalProjectWorktreeCleanup(projectId, {
      scripts: { bash: 'echo done\n', powershell: 'Write-Host other' },
      timeoutMs: 5000,
    });
    expect(await worktree('get', fixture.root, 'cleanup', '--shell', 'bash')).toEqual({
      ok: true,
      workspaceId: 'ws',
      localProjectId: projectId,
      phase: 'cleanup',
      shell: 'bash',
      script: 'echo done\n',
      timeoutMs: 5000,
    });
  });

  it('sets cleanup from a file without printing its contents or replacing PowerShell and timeout', async () => {
    await writeLocalProjectWorktreeCleanup(projectId, {
      scripts: { powershell: 'Write-Host done' },
      timeoutMs: 5000,
    });
    const file = path.join(fixture.root, 'cleanup.sh');
    const script = 'echo "cleaning"\n./cleanup.sh\n';
    await writeFile(file, script);
    expect(await worktree('set', projectId, 'cleanup', '--shell', 'bash', '--file', file)).toEqual({
      ok: true,
      workspaceId: 'ws',
      localProjectId: projectId,
      phase: 'cleanup',
      shell: 'bash',
      action: 'set',
    });
    expect(await readLocalProjectWorktreeCleanup(projectId)).toEqual({
      scripts: { bash: script, powershell: 'Write-Host done' },
      timeoutMs: 5000,
    });
  });

  it('accepts PowerShell setup on stdin and clears only that script', async () => {
    const script = 'Write-Host "你好"\r\n';
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      Readable.from([Buffer.from(script)]) as typeof process.stdin
    );
    const args = [projectId, 'setup', '--shell', 'powershell'];
    await writeLocalProjectWorktreeCleanup(projectId, { scripts: { bash: 'keep cleanup' } });
    await worktree('set', ...args, '--file', '-');
    expect(await worktree('get', ...args)).toMatchObject({ script });
    expect(await worktree('clear', ...args)).toMatchObject({ ok: true, action: 'clear' });
    expect(await worktree('get', ...args)).toMatchObject({ script: null });
    expect(await readLocalProjectWorktreeCleanup(projectId)).toEqual({
      scripts: { bash: 'keep cleanup' },
    });
  });

  it('keeps existing scripts when a read fails or the input is empty', async () => {
    const config = { scripts: { bash: 'keep me' } };
    await writeLocalProjectWorktreeCleanup(projectId, config);
    const file = path.join(fixture.root, 'empty');
    await writeFile(file, ' \n');
    await expect(worktree('set', projectId, 'cleanup', '--file', file)).rejects.toThrow(
      'Empty script'
    );
    fixture.denied = true;
    await expect(worktree('clear', projectId, 'cleanup')).rejects.toThrow('Access denied');
    expect(await readLocalProjectWorktreeCleanup(projectId)).toEqual(config);
  });

  it('requires a unique registration and clears only the selected shell', async () => {
    fixture.duplicate = true;
    const config = { scripts: { bash: 'keep', powershell: 'remove' }, timeoutMs: 1234 };
    await writeLocalProjectWorktreeCleanup(projectId, config);
    const args = ['clear', projectId, 'cleanup', '--shell', 'powershell'];
    await expect(worktree(...args)).rejects.toThrow('--workspace');
    await expect(worktree(...args, '--workspace', 'unknown')).rejects.toThrow('not found');
    expect(await readLocalProjectWorktreeCleanup(projectId)).toEqual(config);
    await worktree(...args, '--workspace', 'ws');
    expect(await readLocalProjectWorktreeCleanup(projectId)).toEqual({
      scripts: { bash: 'keep' },
      timeoutMs: 1234,
    });
  });
});
