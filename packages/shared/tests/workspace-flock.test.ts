import { describe, expect, it } from 'vitest';

import { AGENT_ROLE_VERSION, type AgentRole } from '../src/agent-role';
import type { AgentConfigId, AgentRoleId, MachineId, McpServerId } from '../src/ids';
import {
  applyWorkspaceFlockRowEvents,
  deleteWorkspaceMemberGitIdentityFromFlock,
  getProjectMcpDefaults,
  getWorkspaceMemberGitIdentity,
  listWorkspaceAgentRoles,
  listWorkspacePinSections,
  readWorkspaceMemberGitIdentityFromFlock,
  writeWorkspaceAgentRoleToFlock,
  writeWorkspaceMemberGitIdentityToFlock,
  listWorkspaceMcpServers,
  readWorkspaceFlockRowsFromFlock,
  workspaceFlockKeys,
  writeWorkspaceMcpServerToFlock,
  type WorkspaceFlockKey,
  type WorkspaceFlockWritableFlock,
} from '../src/workspace-flock';
import {
  buildGitHubNoreplyEmail,
  resolveConfiguredLodyGitIdentity,
  type MemberGitIdentityPreference,
} from '../src/git-commit-identity';
import { getProjectMcpKey, type WorkspaceMcpServerMeta } from '../src/workspace-mcp';
import { splitMcpAuthentication, assertPublicMcpServer } from '../src/mcp-authentication';

const id = (value: string): McpServerId => value as McpServerId;
const agentRole = (roleId: string, overrides: Partial<AgentRole> = {}): AgentRole => ({
  v: AGENT_ROLE_VERSION,
  id: roleId as AgentRoleId,
  ownerUserId: 'user-1',
  visibility: 'private',
  name: roleId,
  machineId: 'machine-1' as MachineId,
  agentConfigId: 'config-1' as AgentConfigId,
  runConfig: {},
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const entry = (serverId: string, name = serverId): WorkspaceMcpServerMeta => ({
  id: id(serverId),
  name,
  transport: 'stdio',
  connection: { transport: 'stdio', command: 'node' },
  createdAt: 1,
  updatedAt: 1,
});

it('keeps manual secrets outside shared writes and strips old credentials on read without mutating the document', () => {
  const flock = new FakeWorkspaceFlock();
  const privateEntry: WorkspaceMcpServerMeta = {
    ...entry('private'),
    transport: 'http',
    connection: {
      transport: 'http',
      url: 'https://example.test/mcp',
      bearerToken: 'private-token',
      headers: { 'X-Key': 'private-key', 'X-Env': '${LOCAL_KEY}' },
    },
  };
  expect(() => writeWorkspaceMcpServerToFlock(flock, privateEntry)).toThrow('local machine');
  expect(flock.rows.size).toBe(0);
  expect(() =>
    writeWorkspaceMcpServerToFlock(flock, {
      ...privateEntry,
      connection: {
        transport: 'http',
        url: 'https://example.test/mcp',
        headers: Object.fromEntries([['__proto__', 'private-prototype-token']]),
      },
    })
  ).toThrow('local machine');
  const split = splitMcpAuthentication(
    privateEntry.connection ?? { transport: 'stdio', command: 'node' }
  );
  expect(split.authentication).toEqual({
    bearerToken: 'private-token',
    headers: { 'X-Key': 'private-key' },
  });
  writeWorkspaceMcpServerToFlock(flock, { ...privateEntry, connection: split.connection });
  expect(JSON.stringify([...flock.rows.values()])).not.toContain('private-token');
  expect(JSON.stringify([...flock.rows.values()])).not.toContain('private-key');
  expect(listWorkspaceMcpServers(readWorkspaceFlockRowsFromFlock(flock))[0]?.connection).toEqual({
    transport: 'http',
    url: 'https://example.test/mcp',
    authentication: 'local',
    headers: { 'X-Env': '${LOCAL_KEY}' },
  });
  flock.set(workspaceFlockKeys.mcpServer(privateEntry.id), privateEntry);
  const normalized = listWorkspaceMcpServers(readWorkspaceFlockRowsFromFlock(flock));
  expect(JSON.stringify(normalized)).not.toContain('private-token');
  expect(JSON.stringify([...flock.rows.values()])).toContain('private-token');
  expect(() =>
    assertPublicMcpServer({
      ...privateEntry,
      connection: {
        transport: 'http',
        url: 'https://user:private-password@example.test/mcp?token=private-token',
      },
    })
  ).toThrow('URLs must not contain credentials');
});

class FakeWorkspaceFlock implements WorkspaceFlockWritableFlock {
  readonly rows = new Map<string, { key: WorkspaceFlockKey; value: unknown }>();
  readonly scanOptions: Array<{ prefix?: readonly unknown[] } | undefined> = [];
  commits = 0;

  scan(options?: { prefix?: readonly unknown[] }) {
    this.scanOptions.push(options);
    return [...this.rows.values()].filter(
      ({ key }) => options?.prefix?.every((part, index) => key[index] === part) ?? true
    );
  }

  set(key: WorkspaceFlockKey, value: unknown): void {
    this.rows.set(JSON.stringify(key), { key: [...key] as WorkspaceFlockKey, value });
  }

  delete(key: WorkspaceFlockKey): void {
    this.rows.delete(JSON.stringify(key));
  }

  commit(): void {
    this.commits += 1;
  }
}

describe('workspace Flock helpers', () => {
  it('reads pin sections in order and drops malformed rows without disturbing other families', () => {
    const flock = new FakeWorkspaceFlock();
    const role = agentRole('role-1');
    flock.set(workspaceFlockKeys.agentRole(role.id), role);
    flock.set(workspaceFlockKeys.pinSection('later'), {
      id: 'later',
      name: 'Later',
      orderKey: '81',
    });
    flock.set(workspaceFlockKeys.pinSection('first'), {
      id: 'first',
      name: '  Maintenance  ',
      orderKey: '80',
    });
    flock.set(workspaceFlockKeys.pinSection('no-key'), { id: 'no-key', name: 'No key' });
    flock.set(workspaceFlockKeys.pinSection('blank'), { id: 'blank', name: ' ', orderKey: '82' });
    flock.set(workspaceFlockKeys.pinSection('other-id'), {
      id: 'mismatch',
      name: 'Mismatch',
      orderKey: '83',
    });

    const rows = readWorkspaceFlockRowsFromFlock(flock);
    expect(listWorkspacePinSections(rows)).toEqual([
      { id: 'first', name: 'Maintenance', orderKey: '80' },
      { id: 'later', name: 'Later', orderKey: '81' },
    ]);
    expect(listWorkspaceAgentRoles(rows).map((entry) => entry.id)).toEqual(['role-1']);
  });

  it('applies pin section deletions from remote events', () => {
    const flock = new FakeWorkspaceFlock();
    flock.set(workspaceFlockKeys.pinSection('s'), { id: 's', name: 'S', orderKey: '80' });
    const rows = readWorkspaceFlockRowsFromFlock(flock);
    const next = applyWorkspaceFlockRowEvents(rows, [{ key: ['pinSection', 's'] }]);
    expect(listWorkspacePinSections(next)).toEqual([]);
  });

  it('normalizes a secret-shaped option out of a stored role row', () => {
    const flock = new FakeWorkspaceFlock();
    const role = agentRole('role-1');
    flock.set(workspaceFlockKeys.agentRole(role.id), {
      ...role,
      runConfig: { modelId: 'gpt-5.6', configOptionValues: { api_key: 'sk-live', fast: true } },
    });
    expect(listWorkspaceAgentRoles(readWorkspaceFlockRowsFromFlock(flock))[0]?.runConfig).toEqual({
      modelId: 'gpt-5.6',
      configOptionValues: { fast: true },
    });
  });

  it('stores a multi-machine role as v2 and a single-machine role as the unchanged v1 row', () => {
    const flock = new FakeWorkspaceFlock();
    const key = workspaceFlockKeys.agentRole('role-1' as AgentRoleId);
    const single = agentRole('role-1', { runConfig: { modelId: 'gpt-5.6' } });
    writeWorkspaceAgentRoleToFlock(flock, single);
    const storedSingle = flock.rows.get(JSON.stringify(key))?.value as Record<string, unknown>;
    // Exactly what an older client wrote and still reads.
    expect(storedSingle).toMatchObject({ v: 1, machineId: 'machine-1', agentConfigId: 'config-1' });
    expect(storedSingle).not.toHaveProperty('additionalTargets');
    expect(storedSingle).not.toHaveProperty('targets');

    const multi: AgentRole = {
      ...single,
      alias: 'Reviewer-Mac',
      additionalTargets: [
        {
          machineId: 'machine-2' as MachineId,
          agentConfigId: 'config-2' as AgentConfigId,
          runConfig: { modelId: 'gpt-5.6-luna' },
        },
      ],
    };
    expect(writeWorkspaceAgentRoleToFlock(flock, multi)).toBe(true);
    const storedMulti = flock.rows.get(JSON.stringify(key))?.value as Record<string, unknown>;
    // Older clients accept only v1, so they skip this row instead of rewriting
    // it without the second machine.
    expect(storedMulti.v).toBe(2);
    expect(storedMulti).not.toHaveProperty('machineId');
    expect(storedMulti.targets).toEqual([
      {
        machineId: 'machine-1',
        agentConfigId: 'config-1',
        runConfig: { modelId: 'gpt-5.6' },
        alias: 'Reviewer-Mac',
      },
      { machineId: 'machine-2', agentConfigId: 'config-2', runConfig: { modelId: 'gpt-5.6-luna' } },
    ]);
    expect(listWorkspaceAgentRoles(readWorkspaceFlockRowsFromFlock(flock))).toEqual([multi]);
    expect(writeWorkspaceAgentRoleToFlock(flock, multi)).toBe(false);

    // Back to one machine: the row returns to the v1 shape and the alias goes.
    writeWorkspaceAgentRoleToFlock(flock, single);
    expect(flock.rows.get(JSON.stringify(key))?.value).toMatchObject({ v: 1 });
  });
});

describe('project MCP preferences', () => {
  it('reads replacement selections and explicit empty rows without changing catalog entries', () => {
    const flock = new FakeWorkspaceFlock();
    const key = getProjectMcpKey({ kind: 'github', repoFullName: 'Example/Repo', branch: 'main' })!;
    writeWorkspaceMcpServerToFlock(flock, entry('a'));
    flock.set(workspaceFlockKeys.projectMcpDefault(key), { ids: [id('a'), id('a')] });
    expect(getProjectMcpDefaults(readWorkspaceFlockRowsFromFlock(flock))[key]).toEqual({
      ids: ['a'],
    });
    flock.set(workspaceFlockKeys.projectMcpDefault(key), { ids: [] });
    const rows = readWorkspaceFlockRowsFromFlock(flock);
    expect(getProjectMcpDefaults(rows)[key]).toEqual({ ids: [] });
    expect(listWorkspaceMcpServers(rows)).toEqual([entry('a')]);
    const deleted = applyWorkspaceFlockRowEvents(rows, [
      { key: workspaceFlockKeys.projectMcpDefault(key) },
    ]);
    expect(getProjectMcpDefaults(deleted)[key]).toBeUndefined();
  });
});

describe('member git commit identity preferences', () => {
  it('stores per-member compact wire rows, isolates users, and rejects malformed custom rows', () => {
    const flock = new FakeWorkspaceFlock();
    const alicePref: MemberGitIdentityPreference = {
      mode: 'custom',
      overrideMyMachine: true,
      customName: 'Alice Corp',
      customEmail: 'alice@corp.example',
      updatedAt: 100,
    };
    const bobPref: MemberGitIdentityPreference = {
      mode: 'github_noreply',
      overrideMyMachine: false,
      updatedAt: 200,
    };

    expect(writeWorkspaceMemberGitIdentityToFlock(flock, 'user-alice', alicePref)).toBe(true);
    expect(writeWorkspaceMemberGitIdentityToFlock(flock, 'user-alice', alicePref)).toBe(false);
    expect(writeWorkspaceMemberGitIdentityToFlock(flock, 'user-bob', bobPref)).toBe(true);

    // Compact wire format uses short keys and omits default false / unused fields.
    expect(flock.rows.get(JSON.stringify(['gitId', 'user-alice']))?.value).toEqual({
      m: 'c',
      o: true,
      n: 'Alice Corp',
      e: 'alice@corp.example',
      u: 100,
    });
    expect(flock.rows.get(JSON.stringify(['gitId', 'user-bob']))?.value).toEqual({
      m: 'gh',
      u: 200,
    });

    const rows = readWorkspaceFlockRowsFromFlock(flock);
    expect(getWorkspaceMemberGitIdentity(rows, 'user-alice')).toEqual(alicePref);
    expect(getWorkspaceMemberGitIdentity(rows, 'user-bob')).toEqual(bobPref);
    expect(getWorkspaceMemberGitIdentity(rows, 'user-carol')).toBeUndefined();
    expect(readWorkspaceMemberGitIdentityFromFlock(flock, 'user-alice')).toEqual(alicePref);

    // Invalid custom identity (control chars or missing email) is rejected without writing.
    expect(
      writeWorkspaceMemberGitIdentityToFlock(flock, 'user-carol', {
        mode: 'custom',
        overrideMyMachine: false,
        customName: 'Carol\nInjected',
        customEmail: 'carol@example.com',
        updatedAt: 300,
      })
    ).toBe(false);
    expect(readWorkspaceMemberGitIdentityFromFlock(flock, 'user-carol')).toBeUndefined();

    // Deleting Alice's row leaves Bob's row intact.
    expect(deleteWorkspaceMemberGitIdentityFromFlock(flock, 'user-alice')).toBe(true);
    expect(deleteWorkspaceMemberGitIdentityFromFlock(flock, 'user-alice')).toBe(false);
    expect(readWorkspaceMemberGitIdentityFromFlock(flock, 'user-alice')).toBeUndefined();
    expect(readWorkspaceMemberGitIdentityFromFlock(flock, 'user-bob')).toEqual(bobPref);

    // Incremental event updates apply cleanly.
    const updatedRows = applyWorkspaceFlockRowEvents(rows, [
      { key: workspaceFlockKeys.gitId('user-alice') },
      {
        key: workspaceFlockKeys.gitId('user-carol'),
        value: { m: 'a', o: true, u: 400 },
      },
    ]);
    expect(getWorkspaceMemberGitIdentity(updatedRows, 'user-alice')).toBeUndefined();
    expect(getWorkspaceMemberGitIdentity(updatedRows, 'user-carol')).toEqual({
      mode: 'account',
      overrideMyMachine: true,
      updatedAt: 400,
    });
  });

  it('resolves auto (github_noreply -> account), account, strict github_noreply, and custom identities', () => {
    expect(buildGitHubNoreplyEmail('4324', 'ada')).toBe('4324+ada@users.noreply.github.com');
    expect(buildGitHubNoreplyEmail('not-a-num', 'ada')).toBeUndefined();

    const profile = {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      githubAccountId: '4324',
      githubLogin: 'ada',
    };
    // Default `auto` prefers GitHub noreply when linked, falling back to Lody account when unlinked.
    expect(resolveConfiguredLodyGitIdentity({ mode: 'auto' }, profile)).toEqual({
      name: 'Ada Lovelace',
      email: '4324+ada@users.noreply.github.com',
      kind: 'github_noreply',
    });
    expect(
      resolveConfiguredLodyGitIdentity(
        { mode: 'auto' },
        { name: 'Ada Lovelace', email: 'ada@example.com' }
      )
    ).toEqual({
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      kind: 'account',
    });
    expect(resolveConfiguredLodyGitIdentity({ mode: 'account' }, profile)).toEqual({
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      kind: 'account',
    });
    expect(resolveConfiguredLodyGitIdentity({ mode: 'github_noreply' }, profile)).toEqual({
      name: 'Ada Lovelace',
      email: '4324+ada@users.noreply.github.com',
      kind: 'github_noreply',
    });
    // Strict `github_noreply` never silently falls back to real account email when unlinked.
    expect(
      resolveConfiguredLodyGitIdentity(
        { mode: 'github_noreply' },
        { name: 'Ada Lovelace', email: 'ada@example.com' }
      )
    ).toBeUndefined();
    expect(
      resolveConfiguredLodyGitIdentity(
        { mode: 'account' },
        { ...profile, email: 'local@lody.local' }
      )
    ).toEqual({
      name: 'Ada Lovelace',
      email: '4324+ada@users.noreply.github.com',
      kind: 'github_noreply',
    });
    expect(
      resolveConfiguredLodyGitIdentity(
        { mode: 'custom', customName: 'Ada Work', customEmail: 'ada@work.example' },
        profile
      )
    ).toEqual({
      name: 'Ada Work',
      email: 'ada@work.example',
      kind: 'custom',
    });
  });
});

it('removes a pinned release from the local catalog when a synced row no longer matches its disclosure', async () => {
  const { listWorkspacePlugins, writeWorkspacePluginToFlock } =
    await import('../src/workspace-flock');
  const flock = new FakeWorkspaceFlock();
  const pin = {
    plugin_id: 'clock',
    source: {
      kind: 'npm' as const,
      package_name: '@example/clock',
      exact_version: '1.0.0',
      integrity: 'sha512-' + 'A'.repeat(86) + '==',
    },
    manifest_summary: {
      id: 'clock',
      sdk: '^1.0.0',
      title: 'Clock',
      version: '1.0.0',
      client: 'client.js',
    },
    permissions: [],
    config_schema: {},
    enabled: true,
    machine_sync: 'manual' as const,
  };
  const { pluginOwnerSyncSubject } = await import('../src/plugins/workspace-entry');
  const { listPluginOwnerPins } = await import('../src/workspace-flock');
  const approved = {
    ...pin,
    machine_sync: 'owner_machines' as const,
    sync_decision_id: crypto.randomUUID(),
    sync_owner_user_id: 'alice',
    sync_signature: 'proof',
  };
  const aliceKey = workspaceFlockKeys.pluginOwnerSync('alice', pin.plugin_id);
  const bobKey = workspaceFlockKeys.pluginOwnerSync('bob', pin.plugin_id);
  const rows = applyWorkspaceFlockRowEvents({}, [
    { key: aliceKey, value: approved },
    { key: bobKey, value: approved },
  ]);
  expect(listPluginOwnerPins(rows)).toEqual([approved]);
  expect(listWorkspacePlugins(rows)).toEqual([]);
  expect(
    listPluginOwnerPins(applyWorkspaceFlockRowEvents(rows, [{ key: aliceKey, value: undefined }]))
  ).toEqual([]);
  expect(pluginOwnerSyncSubject({ ...approved, sync_owner_user_id: 'bob' }).contentDigest).not.toBe(
    pluginOwnerSyncSubject(approved).contentDigest
  );
  expect(() => pluginOwnerSyncSubject(pin)).toThrow();
  expect(writeWorkspacePluginToFlock(flock, pin)).toBe(true);
  const before = readWorkspaceFlockRowsFromFlock(flock);
  expect(listWorkspacePlugins(before)).toEqual([pin]);
  expect(
    listWorkspacePlugins(
      applyWorkspaceFlockRowEvents(before, [
        {
          key: workspaceFlockKeys.plugin('clock'),
          value: {
            ...pin,
            manifest_summary: { ...pin.manifest_summary, permissions: ['sessions.approve'] },
          },
        },
      ])
    )
  ).toEqual([]);
});
