import { describe, expect, it, vi } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
import {
  AGENT_ROLE_VERSION,
  getMachineFlockDocId,
  getProjectMcpKey,
  machineFlockKeys,
  normalizeAgentRole,
  workspaceFlockKeys,
  type AgentConfigId,
  type AgentRole,
  type AgentRoleId,
  type LocalProjectId,
  type MachineId,
  type McpServerId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import {
  McpDefaultWriteError,
  ProjectMcpDefaultWriteError,
  deleteWorkspaceMemberGitIdentity,
  deleteWorkspacePinSection,
  putMachineMcpDefault,
  putProjectMcpDefault,
  resolveMachineMcpDefaultManagement,
  resolveProjectMcpDefaultManagement,
  writeWorkspaceAgentRole,
  writeWorkspaceMemberGitIdentity,
  writeWorkspacePinSection,
  type WorkspaceCatalogWriteDeps,
} from '../src/lib/workspace-catalog-write';
import {
  acquireWorkspaceCatalog,
  EMPTY_WORKSPACE_CATALOG,
} from '../src/lib/workspace-catalog-room';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import { createDirectWorkspaceWriter } from '../src/providers/workspace-writer-impl';

const workspaceId = 'workspace-1' as WorkspaceCatalogWriteDeps['workspaceId'];
const entry: WorkspaceMcpServerMeta = {
  id: 'server-1' as WorkspaceMcpServerMeta['id'],
  name: 'Files',
  transport: 'stdio',
  connection: { transport: 'stdio', command: 'mcp-files' },
  createdAt: 1,
  updatedAt: 1,
};
const role: AgentRole = {
  v: AGENT_ROLE_VERSION,
  id: 'role-1' as AgentRoleId,
  ownerUserId: 'user-1',
  visibility: 'private',
  name: 'Reviewer',
  machineId: 'machine-1' as MachineId,
  agentConfigId: 'config-1' as AgentConfigId,
  runConfig: {},
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
};

/**
 * The upload hangs until the test releases it. That is the whole property under
 * test: a write resolves while the round trip is still in flight, so nothing
 * the user is waiting on is tied to the network.
 */
function createDeps(options?: { openError?: Error; syncError?: Error }) {
  const calls: string[] = [];
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  const syncOnce = vi.fn(async () => {
    calls.push('syncOnce:start');
    await uploadGate;
    calls.push('syncOnce:end');
    if (options?.syncError) throw options.syncError;
  });
  const deps = {
    workspaceId,
    writer: {
      flockRowPut: vi.fn(async () => {
        calls.push('flockRowPut');
      }),
      flockRowDelete: vi.fn(async () => {
        calls.push('flockRowDelete');
      }),
    },
    repo: {
      openFlockDoc: vi.fn(async () => {
        calls.push('openFlockDoc');
        if (options?.openError) throw options.openError;
        return { syncOnce };
      }),
    },
  } as unknown as WorkspaceCatalogWriteDeps;
  return { calls, deps, releaseUpload };
}

describe('workspace catalog writes', () => {
  const settle = async () => {
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
  };

  it('stores a multi-machine role in the row shape older clients skip', async () => {
    const flock = new Flock('catalog-write-multi');
    const repo = { openFlockDoc: async () => ({ flock, syncOnce: async () => {} }) };
    const deps = {
      workspaceId,
      repo,
      writer: createDirectWorkspaceWriter({ repo } as never),
    } as unknown as WorkspaceCatalogWriteDeps;
    const multi: AgentRole = {
      ...role,
      additionalTargets: [
        {
          machineId: 'machine-2' as MachineId,
          agentConfigId: 'config-2' as AgentConfigId,
          runConfig: {},
        },
      ],
    };
    const key = workspaceFlockKeys.agentRole(role.id);

    await writeWorkspaceAgentRole(deps, role);
    expect(flock.get(key)).toEqual(role);

    await writeWorkspaceAgentRole(deps, multi);
    expect(flock.get(key)).toMatchObject({ v: 2 });
    expect(flock.get(key)).not.toHaveProperty('additionalTargets');
    expect(normalizeAgentRole(flock.get(key))).toEqual(multi);
  });
});

describe('pin section writes', () => {
  const settle = async () => {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
  };

  it('publishes created, renamed and deleted sections to the shared catalog snapshot', async () => {
    const flock = new Flock('catalog-pin-sections');
    const repo = {
      openFlockDoc: async () => ({
        flock,
        syncOnce: async () => {},
        joinRoom: async () => ({
          unsubscribe: () => {},
          firstSyncedWithRemote: new Promise(() => {}),
        }),
      }),
    };
    const deps = {
      workspaceId,
      repo,
      writer: createDirectWorkspaceWriter({ repo } as never),
    } as unknown as WorkspaceCatalogWriteDeps;
    const runtime = { workspaceId, repo } as unknown as WorkspaceRuntime;
    let latest = EMPTY_WORKSPACE_CATALOG;
    const watched = acquireWorkspaceCatalog(runtime, (snapshot) => {
      latest = snapshot;
    });
    await settle();
    expect(latest.pinSections).toEqual([]);

    await writeWorkspacePinSection(deps, { id: 'later', name: 'Later', orderKey: '81' });
    await writeWorkspacePinSection(deps, { id: 'ops', name: 'Ops', orderKey: '80' });
    await settle();
    expect(latest.pinSections.map((section) => section.id)).toEqual(['ops', 'later']);

    await writeWorkspacePinSection(deps, { id: 'ops', name: 'Maintenance', orderKey: '82' });
    await deleteWorkspacePinSection(deps, 'later');
    await settle();
    expect(latest.pinSections).toEqual([{ id: 'ops', name: 'Maintenance', orderKey: '82' }]);

    watched.release();
  });

  it('refuses a section the shared catalog would drop', async () => {
    const { deps } = createDeps();
    await expect(
      writeWorkspacePinSection(deps, { id: 'blank', name: '  ', orderKey: '80' })
    ).rejects.toThrow();
  });
});

describe('project default MCP writes', () => {
  const settle = async () => {
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
  };
  const localTarget = {
    workspaceId,
    project: { kind: 'local' as const, localProjectId: 'project-1' as LocalProjectId },
    machineId: 'machine-1',
  };
  const owner = {
    kind: 'local' as const,
    currentUserId: 'user-1',
    machineOwnerUserId: 'user-1',
    workspaceMode: 'plaintext' as const,
  };
  const ids = ['server-1', 'server-2'] as McpServerId[];

  it('records an explicit empty list, and ignores the branch and worktree', async () => {
    const { deps } = createDeps();
    await putProjectMcpDefault(
      deps,
      {
        ...localTarget,
        project: { ...localTarget.project, branch: 'feature', useWorktree: true },
      },
      owner,
      []
    );
    expect(deps.writer.flockRowPut).toHaveBeenCalledWith(
      expect.any(String),
      workspaceFlockKeys.projectMcpDefault(
        getProjectMcpKey(localTarget.project, localTarget.machineId)!
      ),
      { ids: [] }
    );
  });

  it.each([
    ['a teammate on the owner’s machine', { ...owner, currentUserId: 'user-2' }],
    ['a signed-out user', { ...owner, currentUserId: null }],
    ['an unknown machine owner', { ...owner, machineOwnerUserId: null }],
    [
      'a GitHub grant for a local project',
      { kind: 'github' as const, currentUserId: 'user-1', repoInWorkspace: true },
    ],
  ])('refuses %s at the write, not only in the UI', async (_name, access) => {
    const { deps } = createDeps();
    await expect(putProjectMcpDefault(deps, localTarget, access, ids)).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(deps.writer.flockRowPut).not.toHaveBeenCalled();
  });

  it('refuses a repository that is not connected to the workspace', async () => {
    const { deps } = createDeps();
    const github = {
      workspaceId,
      project: { kind: 'github' as const, repoFullName: 'LodyAI/Lody', branch: 'main' },
    };
    await expect(
      putProjectMcpDefault(
        deps,
        github,
        { kind: 'github', currentUserId: 'user-1', repoInWorkspace: false },
        ids
      )
    ).rejects.toBeInstanceOf(ProjectMcpDefaultWriteError);
    await putProjectMcpDefault(
      deps,
      github,
      { kind: 'github', currentUserId: 'user-1', repoInWorkspace: true },
      ids
    );
    expect(deps.writer.flockRowPut).toHaveBeenCalledTimes(1);
  });

  it('refuses another workspace’s project and malformed ids', async () => {
    const { deps } = createDeps();
    await expect(
      putProjectMcpDefault(
        deps,
        { ...localTarget, workspaceId: 'workspace-2' as typeof workspaceId },
        owner,
        ids
      )
    ).rejects.toMatchObject({ code: 'workspace_mismatch' });
    await expect(
      putProjectMcpDefault(deps, localTarget, owner, [' '] as McpServerId[])
    ).rejects.toMatchObject({ code: 'invalid_selection' });
    expect(deps.writer.flockRowPut).not.toHaveBeenCalled();
  });

  it('writes and deletes per-member git identity rows in compact Flock wire format', async () => {
    const flock = new Flock('catalog-write-git-id');
    const repo = { openFlockDoc: async () => ({ flock, syncOnce: async () => {} }) };
    const deps = {
      workspaceId,
      repo,
      writer: createDirectWorkspaceWriter({ repo } as never),
    } as unknown as WorkspaceCatalogWriteDeps;

    await writeWorkspaceMemberGitIdentity(deps, 'user-alice', {
      mode: 'custom',
      overrideMyMachine: true,
      customName: 'Alice Work',
      customEmail: 'alice@corp.example',
      updatedAt: 100,
    });
    expect(flock.get(workspaceFlockKeys.gitId('user-alice'))).toEqual({
      m: 'c',
      o: true,
      n: 'Alice Work',
      e: 'alice@corp.example',
      u: 100,
    });

    await expect(
      writeWorkspaceMemberGitIdentity(deps, 'user-alice', {
        mode: 'custom',
        overrideMyMachine: false,
        customName: 'Alice',
        customEmail: 'not-an-email',
        updatedAt: 200,
      })
    ).rejects.toThrow('Invalid Git commit identity preference');

    await deleteWorkspaceMemberGitIdentity(deps, 'user-alice');
    expect(flock.get(workspaceFlockKeys.gitId('user-alice'))).toBeUndefined();
  });
});

describe('machine default MCP writes', () => {
  const machineId = 'machine-1' as MachineId;
  const target = { workspaceId, machineId };
  const owner = {
    currentUserId: 'user-1',
    machineOwnerUserId: 'user-1',
    workspaceMode: 'plaintext' as const,
  };
  const ids = ['server-1'] as McpServerId[];

  it('resolves on local durability while best-effort upload is still in flight and preserves explicit empty lists', async () => {
    const { calls, deps, releaseUpload } = createDeps({ syncError: new Error('offline') });
    await putMachineMcpDefault(deps, target, owner, []);
    expect(deps.writer.flockRowPut).toHaveBeenCalledWith(
      getMachineFlockDocId(workspaceId, machineId),
      machineFlockKeys.mcpDefault(),
      { ids: [] }
    );
    expect(calls[0]).toBe('flockRowPut');
    releaseUpload();
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
  });

  it('allows local-only unowned machine writes, while refusing unauthorized, signed-out, or blank targets', async () => {
    const { deps } = createDeps();
    await putMachineMcpDefault(
      deps,
      target,
      {
        currentUserId: null,
        machineOwnerUserId: null,
        workspaceMode: 'plaintext',
        isLocalMachine: true,
      },
      ids
    );
    expect(deps.writer.flockRowPut).toHaveBeenCalledTimes(1);

    const refused = [
      {
        currentUserId: 'user-2',
        machineOwnerUserId: 'user-1',
        workspaceMode: 'plaintext' as const,
      },
      {
        currentUserId: null,
        machineOwnerUserId: 'user-1',
        workspaceMode: 'plaintext' as const,
        isLocalMachine: true,
      },
      {
        currentUserId: 'user-1',
        machineOwnerUserId: null,
        workspaceMode: 'plaintext' as const,
        isLocalMachine: false,
      },
      {
        currentUserId: null,
        machineOwnerUserId: null,
        workspaceMode: 'plaintext' as const,
        isLocalMachine: false,
      },
    ];
    for (const access of refused) {
      await expect(putMachineMcpDefault(deps, target, access, ids)).rejects.toMatchObject({
        code: 'forbidden',
      });
    }
    expect(resolveMachineMcpDefaultManagement({ workspaceId, machineId: '   ' }, owner)).toEqual({
      kind: 'read_only',
      reason: 'no_machine',
    });
    await expect(
      putMachineMcpDefault(
        deps,
        { workspaceId: 'workspace-2' as typeof workspaceId, machineId },
        owner,
        ids
      )
    ).rejects.toBeInstanceOf(McpDefaultWriteError);
    await expect(
      putMachineMcpDefault(deps, target, owner, [' '] as McpServerId[])
    ).rejects.toMatchObject({ code: 'invalid_selection' });
    expect(deps.writer.flockRowPut).toHaveBeenCalledTimes(1);
  });

  it.each(['project', 'machine'] as const)(
    'allows signed-in workspace members to manage %s default MCP on a plaintext Cloud Machine while failing closed in E2EE/unverified',
    async (scope) => {
      const { deps } = createDeps();
      const baseAccess = {
        currentUserId: 'member-2',
        machineOwnerUserId: `svc_ws_${workspaceId}`,
        workspaceMode: 'plaintext' as const,
      };
      if (scope === 'project') {
        const localTarget = {
          workspaceId,
          project: { kind: 'local' as const, localProjectId: 'project-1' as LocalProjectId },
          machineId,
        };
        const cloudAccess = { kind: 'local' as const, ...baseAccess };
        expect(resolveProjectMcpDefaultManagement(localTarget, cloudAccess)).toEqual({
          kind: 'manage',
          projectKey: getProjectMcpKey(localTarget.project, localTarget.machineId),
        });
        await putProjectMcpDefault(deps, localTarget, cloudAccess, ids);
        expect(deps.writer.flockRowPut).toHaveBeenCalledTimes(1);

        for (const denied of [
          { ...cloudAccess, currentUserId: null },
          { ...cloudAccess, machineOwnerUserId: 'svc_ws_other' },
          { ...cloudAccess, workspaceMode: 'e2ee' as const },
          { ...cloudAccess, workspaceMode: 'unverified' as const },
        ]) {
          await expect(putProjectMcpDefault(deps, localTarget, denied, ids)).rejects.toMatchObject({
            code: 'forbidden',
          });
        }
        return;
      }

      expect(resolveMachineMcpDefaultManagement(target, baseAccess)).toEqual({
        kind: 'manage',
        machineId,
      });
      await putMachineMcpDefault(deps, target, baseAccess, ids);
      expect(deps.writer.flockRowPut).toHaveBeenCalledWith(
        getMachineFlockDocId(workspaceId, machineId),
        machineFlockKeys.mcpDefault(),
        { ids }
      );

      for (const denied of [
        { ...baseAccess, currentUserId: null },
        { ...baseAccess, machineOwnerUserId: 'svc_ws_other' },
        { ...baseAccess, workspaceMode: 'e2ee' as const },
        { ...baseAccess, workspaceMode: 'unverified' as const },
      ]) {
        await expect(putMachineMcpDefault(deps, target, denied, ids)).rejects.toMatchObject({
          code: 'forbidden',
        });
      }
    }
  );
});
