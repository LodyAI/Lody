import { describe, expect, it, vi } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
import {
  AGENT_ROLE_VERSION,
  getProjectMcpKey,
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
  ProjectMcpDefaultWriteError,
  deleteWorkspaceMemberGitIdentity,
  deleteWorkspacePinSection,
  putProjectMcpDefault,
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
  const owner = { kind: 'local' as const, currentUserId: 'user-1', machineOwnerUserId: 'user-1' };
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

it('answers new machine nonces outside Settings only from the approving device’s persistent decision', async ({
  onTestFinished,
}) => {
  const queues = new Map<string, Promise<unknown>>();
  vi.stubGlobal('navigator', {
    locks: {
      request(key: string, _options: unknown, work: () => Promise<unknown>) {
        const next = (queues.get(key) ?? Promise.resolve()).then(work);
        queues.set(
          key,
          next.catch(() => {})
        );
        return next;
      },
    },
  });
  onTestFinished(() => vi.unstubAllGlobals());
  await import('fake-indexeddb/auto');
  const { ownerSyncCustody } = await import('../src/plugins/owner-sync-custody');
  const { setPluginOwnerSync, answerPluginOwnerChallenges, subscribePluginOwnerSync } =
    await import('../src/lib/workspace-catalog-write');
  const { workspacePluginEntrySchema, pluginOwnerSyncSubject, syncChallengeSchema } =
    await import('@lody/shared/plugins/workspace-entry');
  const flock = new Flock('owner-sync-client');
  const ready = Promise.withResolvers<void>();
  const repo = {
    openFlockDoc: async () => ({
      flock,
      syncOnce: async () => {},
      joinRoom: async () => {
        ready.resolve();
        return { unsubscribe: () => {}, firstSyncedWithRemote: Promise.resolve() };
      },
    }),
  };
  const runtime = {
    workspaceId,
    accountId: 'alice',
    contentMode: 'e2ee',
    protectedCodeCollabRole: { get: () => 'write' },
    repo,
    writer: createDirectWorkspaceWriter({ repo } as never),
    signPluginOwnerSync: async (pin: Parameters<typeof pluginOwnerSyncSubject>[0]) =>
      pluginOwnerSyncSubject(pin).contentDigest,
  } as unknown as WorkspaceRuntime;
  const pin = workspacePluginEntrySchema.parse({
    plugin_id: 'demo',
    manifest_summary: {
      id: 'demo',
      title: 'Demo',
      client: 'client.js',
      version: '1.0.0',
      sdk: '^1.0.0',
    },
    source: {
      kind: 'npm',
      package_name: 'demo',
      exact_version: '1.0.0',
      integrity: 'sha512-' + 'A'.repeat(86) + '==',
    },
    permissions: [],
    config_schema: {},
    enabled: true,
    machine_sync: 'manual',
  });
  const namespace = crypto.randomUUID();
  const custody = (ns = namespace) => ownerSyncCustody(ns, new AbortController().signal);
  const key = workspaceFlockKeys.pluginOwnerSync('alice', 'demo');
  const ck = workspaceFlockKeys.pluginSyncChallenge('alice', 'machine', 'demo');
  const decision = () => workspacePluginEntrySchema.parse(flock.get(key));
  const current = () => true;
  await setPluginOwnerSync(runtime, pin, true, custody(), current);
  const approved = decision();
  const challenge = () => {
    const q = {
      owner: 'alice',
      plugin: 'demo',
      machine: 'machine',
      decision: approved.sync_signature!,
      nonce: crypto.randomUUID(),
    };
    flock.set(ck, q);
    flock.commit();
    return q;
  };
  const service = (device = namespace) =>
    answerPluginOwnerChallenges(
      runtime,
      custody(device),
      [decision()],
      [syncChallengeSchema.parse(flock.get(ck))],
      current
    );
  const n = challenge();
  await service('different-device');
  expect(flock.get(ck)).toEqual(n);
  const confirmed = Promise.withResolvers<void>();
  const off = flock.subscribe(() => {
    if (syncChallengeSchema.safeParse(flock.get(ck)).data?.confirmation) confirmed.resolve();
  });
  flock.delete(ck);
  flock.commit();
  const stop = subscribePluginOwnerSync(runtime, custody(), current);
  try {
    await ready.promise;
    const live = challenge();
    await confirmed.promise;
    expect(flock.get(ck)).toMatchObject({ nonce: live.nonce, confirmation: expect.any(String) });
  } finally {
    stop();
    off();
  }

  const changed = {
    ...approved,
    source: { ...approved.source, integrity: 'sha512-' + 'B'.repeat(86) + '==' },
  };
  flock.set(key, changed);
  flock.commit();
  const replay = challenge();
  await service();
  expect(flock.get(ck)).toEqual(replay);
  await setPluginOwnerSync(runtime, pin, false, custody('different-device'), current);
  await service();
  flock.set(key, approved);
  flock.commit();
  const after = challenge();
  await service();
  expect(flock.get(ck)).toEqual(after);
  await setPluginOwnerSync(runtime, pin, true, custody(), current);
  const next = decision();
  expect(next.sync_decision_id).not.toBe(approved.sync_decision_id);
  await setPluginOwnerSync(runtime, pin, false, custody(), current);
  flock.set(key, next);
  flock.set(ck, { ...after, decision: next.sync_signature });
  flock.commit();
  await service();
  expect(flock.get(ck)).not.toHaveProperty('confirmation');
});
