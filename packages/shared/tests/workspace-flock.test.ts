import { describe, expect, it } from 'vitest';
import {
  buildAgentMessageAuthor,
  buildExternalMessageAuthor,
  formatBotIncomingTriggerHeader,
} from '../src/message-author';

import { AGENT_ROLE_VERSION, type AgentRole } from '../src/agent-role';
import type {
  AgentConfigId,
  AgentRoleId,
  BotId,
  MachineId,
  McpServerId,
  SessionId,
  WorkspaceId,
} from '../src/ids';
import {
  applyWorkspaceFlockRowEvents,
  deleteMemoryRepoFromFlock,
  deleteWorkspaceMemberGitIdentityFromFlock,
  getProjectMcpDefaults,
  getWorkspaceMemberGitIdentity,
  listWorkspaceAgentRoles,
  listWorkspaceBots,
  listWorkspaceMemoryRepos,
  listWorkspacePinSections,
  readWorkspaceAgentRolesFromFlock,
  readWorkspaceBotFromFlock,
  readWorkspaceBotsFromFlock,
  readWorkspaceMcpCatalogFromFlock,
  readWorkspaceMemberGitIdentityFromFlock,
  writeWorkspaceAgentRoleToFlock,
  writeWorkspaceBotToFlock,
  writeWorkspaceMemberGitIdentityToFlock,
  listWorkspaceMcpServers,
  readMemoryRepoFromFlock,
  readMemoryReposFromFlock,
  readWorkspaceFlockRowsFromFlock,
  workspaceFlockKeys,
  writeMemoryRepoToFlock,
  writeWorkspaceMcpServerToFlock,
  type WorkspaceFlockKey,
  type WorkspaceFlockWritableFlock,
} from '../src/workspace-flock';
import {
  BOT_AVATAR_ROW_VERSION,
  applyBotAvatarsFlockEvents,
  applyBotRequestsFlockEvents,
  applyBotWorkItemFlockEvents,
  botAvatarsFlockKeys,
  botRequestsFlockKeys,
  botStateFlockKeys,
  decodeBotFlockKey,
  deleteBotAvatarFromFlock,
  deleteBotRequestFromFlock,
  deleteBotWorkItemFromBotFlock,
  encodeBotFlockKey,
  getBotAvatarsFlockDocId,
  getBotRequestsFlockDocId,
  getBotStateFlockDocId,
  isBotWorkspaceFlockDocId,
  parseBotStateFlockDocId,
  readAllBotRequestsByBotFromFlock,
  readBotAvatarsFromFlock,
  readBotRequestFromFlock,
  readBotRequestsForBotFromFlock,
  readBotWorkItemsFromBotFlock,
  writeBotAvatarToFlock,
  writeBotRequestToFlock,
  writeBotWorkItemToBotFlock,
  type BotFlockWritable,
} from '../src/bot-flock';
import {
  buildBotPrSignature,
  isSessionOwnedByBotWorkItems,
  normalizeCardSnapshotTurnBySession,
  selectPrunableGeneralWorkItemIds,
  type BotWorkItemDoc,
} from '../src/bot-work-items';
import { formatBotChannelMessagePrompt } from '../src/bot-connectors';
import { ConnectorTriggerConfigSchema } from '../src/bot-triggers';
import {
  normalizeBotCollabRequestDoc,
  selectPrunableCollabRequestIds,
  toRequesterVisibleCollabStatus,
  type BotCollabRequestDoc,
} from '../src/bot-requests';
import {
  BOT_AVATAR_REV_MAX_CHARS,
  BOT_AVATAR_URL_MAX_CHARS,
  BOT_DESCRIPTION_MAX_CHARS,
  WORKSPACE_BOT_VERSION,
  canAccessBotSessionForUser,
  canDirectChatWorkspaceBot,
  canManageWorkspaceBot,
  canReadWorkspaceBot,
  createSpecialistBotId,
  derivePrimaryBotId,
  findManagedActiveWorkspaceBot,
  findPrimaryWorkspaceBot,
  isChildSessionInBotScope,
  isOwnedActivePrimaryBot,
  isSharedTeamBot,
  isSharedTeamBotThread,
  listColleaguePrimaryWorkspaceBots,
  listMentionableWorkspaceBots,
  resolveBotChildSessionScope,
  resolveBotWorkItemsFlockBotId,
  verifyWorkspaceBot,
  verifyWorkspaceBotOwnership,
  findWorkspaceBotBySessionId,
  listSharedSpecialistWorkspaceBots,
  listSpecialistWorkspaceBots,
  normalizeWorkspaceBot,
  toBotProfile,
  type WorkspaceBot,
} from '../src/workspace-bot';
import { selectBotAgentConfig } from '../src/bot-session';
import type { AgentConfigMeta, SessionMeta } from '../src/schema';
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

const makeBot = (
  overrides: Partial<WorkspaceBot> & Pick<WorkspaceBot, 'id' | 'ownerUserId' | 'name'>
): WorkspaceBot => ({
  v: WORKSPACE_BOT_VERSION,
  kind: 'specialist',
  visibility: 'workspace',
  machineId: 'machine-1' as MachineId,
  activeSessionId: `sess-${overrides.id}` as SessionId,
  createdAt: 100,
  updatedAt: 100,
  revision: 1,
  ...overrides,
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

class FakeGenericFlock<
  TKey extends readonly string[] = readonly string[],
> implements BotFlockWritable<TKey> {
  readonly rows = new Map<string, { key: TKey; value: unknown }>();
  readonly scanOptions: Array<{ prefix?: readonly unknown[] } | undefined> = [];
  commits = 0;

  scan(options?: { prefix?: readonly unknown[] }) {
    this.scanOptions.push(options);
    return [...this.rows.values()].filter(
      ({ key }) => options?.prefix?.every((part, index) => key[index] === part) ?? true
    );
  }

  set(key: TKey, value: unknown): void {
    this.rows.set(JSON.stringify(key), { key: [...key] as unknown as TKey, value });
  }

  delete(key: TKey): void {
    this.rows.delete(JSON.stringify(key));
  }

  commit(): void {
    this.commits += 1;
  }
}

class FakeWorkspaceFlock
  extends FakeGenericFlock<WorkspaceFlockKey>
  implements WorkspaceFlockWritableFlock {}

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

describe('WorkspaceBot first-class catalog rows', () => {
  it('stores, normalizes, lists, and applies remote deletes for Bot entities in Workspace Flock', () => {
    const flock = new FakeWorkspaceFlock();
    const wsId = 'ws-bot-1' as WorkspaceId;
    const primaryId = derivePrimaryBotId(wsId, 'user-1');
    const releaseId = 'bot:spec:user-1:rel' as BotId;
    const teammateId = 'bot:spec:user-2:ops' as BotId;

    const primaryBot = makeBot({
      id: primaryId,
      ownerUserId: 'user-1',
      kind: 'primary',
      name: '塞尔达',
      memory: { providerId: 'lody-memory', memoryId: 'zelda-memory' },
      agentConfigId: 'config-1' as AgentConfigId,
      activeSessionId: 'sess-primary-1' as SessionId,
      mcpServerIds: [id('mcp-github')],
      skillNames: ['release-checklist'],
    });
    const releaseBot = makeBot({
      id: releaseId,
      ownerUserId: 'user-1',
      visibility: 'private',
      name: 'Release Bot',
      description: 'x'.repeat(BOT_DESCRIPTION_MAX_CHARS + 40),
      avatarRev: 'r'.repeat(BOT_AVATAR_REV_MAX_CHARS + 10),
      agentConfigId: 'config-1' as AgentConfigId,
      activeSessionId: 'sess-release-1' as SessionId,
      createdAt: 200,
      updatedAt: 200,
    });
    const teammateBot = makeBot({
      id: teammateId,
      ownerUserId: 'user-2',
      name: 'Ops Bot',
      machineId: 'machine-2' as MachineId,
      activeSessionId: 'sess-teammate-1' as SessionId,
      createdAt: 150,
      updatedAt: 150,
    });

    expect(writeWorkspaceBotToFlock(flock, primaryBot)).toBe(true);
    expect(writeWorkspaceBotToFlock(flock, primaryBot)).toBe(false);
    expect(writeWorkspaceBotToFlock(flock, releaseBot)).toBe(true);
    expect(writeWorkspaceBotToFlock(flock, teammateBot)).toBe(true);

    const rows = readWorkspaceFlockRowsFromFlock(flock);
    const listed = listWorkspaceBots(rows);
    expect(listed.map((b) => b.id)).toEqual([primaryId, teammateId, releaseId]);

    const storedRelease = listed.find((b) => b.id === releaseId)!;
    expect(storedRelease.description?.length).toBe(BOT_DESCRIPTION_MAX_CHARS);
    expect(storedRelease.avatarRev?.length).toBe(BOT_AVATAR_REV_MAX_CHARS);
    expect(
      normalizeWorkspaceBot({ ...storedRelease, isArchived: true })?.avatarRev
    ).toBeUndefined();
    expect(toBotProfile(primaryBot, 'data:image/jpeg;base64,abc').avatarUrl).toBe(
      'data:image/jpeg;base64,abc'
    );
    expect(readWorkspaceBotsFromFlock(flock).map((b) => b.id)).toEqual([
      primaryId,
      teammateId,
      releaseId,
    ]);
    flock.scanOptions.length = 0;
    expect(readWorkspaceAgentRolesFromFlock(flock)).toEqual([]);
    expect(readWorkspaceMcpCatalogFromFlock(flock)).toEqual({});
    expect(flock.scanOptions).toEqual([{ prefix: ['agentRole'] }, { prefix: ['mcpServer'] }]);
    expect(readWorkspaceBotFromFlock(flock, primaryId)).toEqual(primaryBot);
    flock.set(workspaceFlockKeys.bot(primaryId), {
      ...primaryBot,
      tone: 'legacy tone',
      instructions: 'legacy instructions',
    });
    expect(readWorkspaceBotFromFlock(flock, primaryId)).toEqual(primaryBot);
    flock.set(workspaceFlockKeys.bot(primaryId), {
      ...primaryBot,
      memory: { providerId: 'lody-memory', memoryId: 'zelda-memory', extra: true },
    });
    expect(readWorkspaceBotFromFlock(flock, primaryId)?.memory).toBeUndefined();
    expect(
      normalizeWorkspaceBot({
        ...primaryBot,
        tone: 'legacy tone',
        instructions: 'legacy instructions',
      })
    ).toEqual(primaryBot);
    expect(toBotProfile(primaryBot).memory).toEqual(primaryBot.memory);
    expect('tone' in toBotProfile(primaryBot)).toBe(false);
    expect('instructions' in toBotProfile(primaryBot)).toBe(false);
    expect(writeWorkspaceBotToFlock(flock, primaryBot)).toBe(true);

    expect(canReadWorkspaceBot(releaseBot, 'user-1')).toBe(true);
    expect(canReadWorkspaceBot(releaseBot, 'user-2')).toBe(false);
    expect(canReadWorkspaceBot(teammateBot, 'user-1')).toBe(true);
    expect(canManageWorkspaceBot(teammateBot, 'user-1')).toBe(false);
    expect(canManageWorkspaceBot(teammateBot, 'user-2')).toBe(true);

    expect(findPrimaryWorkspaceBot(listed, 'user-1')?.id).toBe(primaryId);
    expect(findPrimaryWorkspaceBot(listed, 'user-2')).toBeNull();
    expect(listSpecialistWorkspaceBots(listed, 'user-1').map((b) => b.id)).toEqual([releaseId]);
    expect(findWorkspaceBotBySessionId(listed, 'sess-primary-1' as SessionId)?.id).toBe(primaryId);

    const afterRemoteDelete = applyWorkspaceFlockRowEvents(rows, [
      { key: workspaceFlockKeys.bot(teammateId) },
    ]);
    expect(listWorkspaceBots(afterRemoteDelete).find((b) => b.id === teammateId)).toBeUndefined();
  });

  it('stores Bot WorkItems and Avatars in dedicated lazy Bot Flocks and rejects evicted families in wf:workspace', () => {
    const wsId = 'ws-1' as WorkspaceId;
    const botA = 'bot:primary:ws-1:user-1' as BotId;
    const botB = 'bot:specialist:user-1:release' as BotId;

    const encodedA = encodeBotFlockKey(botA);
    expect(encodedA).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeBotFlockKey(encodedA)).toBe(botA);
    const botADocId = getBotStateFlockDocId(wsId, botA);
    expect(parseBotStateFlockDocId(botADocId)).toEqual({ workspaceId: wsId, botId: botA });
    expect(isBotWorkspaceFlockDocId(wsId, botADocId)).toBe(true);
    expect(isBotWorkspaceFlockDocId(wsId, getBotRequestsFlockDocId(wsId))).toBe(true);
    expect(isBotWorkspaceFlockDocId(wsId, getBotAvatarsFlockDocId(wsId))).toBe(true);
    expect(isBotWorkspaceFlockDocId('ws-other', botADocId)).toBe(false);

    const botFlock = new FakeGenericFlock();
    const wiA: BotWorkItemDoc = {
      id: 'wi-auth',
      title: 'Ship OAuth callback fix',
      stage: 'working',
      summary: 'Waiting on backend tests',
      createdAt: 100,
      updatedAt: 120,
    };
    const wiDoneOld: BotWorkItemDoc = {
      id: 'wi-old-chat',
      title: 'Old finished chat task',
      stage: 'done',
      origin: 'chat',
      createdAt: 10,
      updatedAt: 10,
    };
    const wiDoneNew: BotWorkItemDoc = {
      id: 'wi-new-chat',
      title: 'New finished chat task',
      stage: 'done',
      origin: 'chat',
      createdAt: 200,
      updatedAt: 200,
    };

    expect(writeBotWorkItemToBotFlock(botFlock, wiA)).toBe(true);
    expect(writeBotWorkItemToBotFlock(botFlock, wiA)).toBe(false);
    expect(writeBotWorkItemToBotFlock(botFlock, wiDoneOld)).toBe(true);
    expect(writeBotWorkItemToBotFlock(botFlock, wiDoneNew)).toBe(true);

    const storedItems = readBotWorkItemsFromBotFlock(botFlock);
    expect(storedItems['wi-auth']).toEqual(wiA);
    expect(selectPrunableGeneralWorkItemIds(storedItems, 1)).toEqual(['wi-old-chat']);

    const afterDeleteEvent = applyBotWorkItemFlockEvents(storedItems, [
      { key: botStateFlockKeys.workItem('wi-old-chat') },
    ]);
    expect(afterDeleteEvent['wi-old-chat']).toBeUndefined();
    expect(deleteBotWorkItemFromBotFlock(botFlock, 'wi-auth')).toBe(true);
    expect(deleteBotWorkItemFromBotFlock(botFlock, 'wi-auth')).toBe(false);
    expect(readBotWorkItemsFromBotFlock(botFlock)['wi-auth']).toBeUndefined();

    // Avatars live in lazy `{workspaceId}:ba` and reject oversized or non-image data URLs.
    const avatarFlock = new FakeGenericFlock();
    const validAvatar = {
      v: BOT_AVATAR_ROW_VERSION,
      rev: 'rev-1',
      dataUrl: 'data:image/jpeg;base64,AAAA',
      updatedAt: 100,
    };
    expect(writeBotAvatarToFlock(avatarFlock, botA, validAvatar)).toBe(true);
    expect(writeBotAvatarToFlock(avatarFlock, botA, validAvatar)).toBe(false);
    expect(
      writeBotAvatarToFlock(avatarFlock, botB, {
        ...validAvatar,
        dataUrl: `data:image/png;base64,${'A'.repeat(BOT_AVATAR_URL_MAX_CHARS + 20)}`,
      })
    ).toBe(false);
    expect(readBotAvatarsFromFlock(avatarFlock)).toEqual({ [botA]: validAvatar });
    const afterAvatarDelete = applyBotAvatarsFlockEvents(readBotAvatarsFromFlock(avatarFlock), [
      { key: botAvatarsFlockKeys.avatar(botA) },
    ]);
    expect(afterAvatarDelete[botA]).toBeUndefined();
    expect(deleteBotAvatarFromFlock(avatarFlock, botA)).toBe(true);
    expect(readBotAvatarsFromFlock(avatarFlock)).toEqual({});

    const childFromOldSession = {
      id: 'worker-1',
      openedBySessionId: 'bot-sess-old',
      openedByBotId: botA,
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    expect(isSessionOwnedByBotWorkItems(childFromOldSession, 'bot-sess-new', undefined, botA)).toBe(
      true
    );
    expect(isSessionOwnedByBotWorkItems(childFromOldSession, 'bot-sess-new', undefined, botB)).toBe(
      false
    );
    expect(
      buildBotPrSignature([
        { url: 'https://github.com/LodyAI/Lody/pull/2', status: 'open', state: { m: 'c', t: 1 } },
        {
          url: 'https://github.com/LodyAI/Lody/pull/1',
          status: 'merged',
          readiness: 'y',
          state: { s: 's', m: 'c', t: 1 },
        },
      ])
    ).toBe(
      buildBotPrSignature([
        {
          url: 'https://github.com/lodyai/lody/pull/1',
          status: 'merged',
          state: { s: 's', m: 'c', t: 1 },
        },
        {
          url: 'https://github.com/LodyAI/Lody/pull/2',
          status: 'open',
          readiness: 'y',
          state: { m: 'c', t: 1 },
        },
      ])
    );
    expect(
      normalizeCardSnapshotTurnBySession({
        ' 550e8400-e29b-41d4-a716-446655440000 ': 'turn-1',
        'bad key': 'turn-2',
        '': 'turn-3',
      })
    ).toEqual({ '550e8400-e29b-41d4-a716-446655440000': 'turn-1' });
  });

  it('lists team-shared specialist Bots, resolves shared thread scope/WorkItems, and enforces live visibility revocation', () => {
    const alicePrimary = makeBot({
      id: derivePrimaryBotId('ws-team', 'alice'),
      kind: 'primary',
      ownerUserId: 'alice',
      name: 'Alice Primary',
      activeSessionId: 'sess-alice-primary' as SessionId,
      machineId: 'machine-alice' as MachineId,
    });
    const aliceSharedRelease = makeBot({
      id: 'bot:specialist:alice:rel' as BotId,
      ownerUserId: 'alice',
      name: 'Release Assistant',
      activeSessionId: 'sess-alice-rel' as SessionId,
      machineId: 'machine-alice' as MachineId,
      createdAt: 200,
      updatedAt: 200,
    });
    const alicePrivate = {
      ...aliceSharedRelease,
      id: 'bot:specialist:alice:priv' as BotId,
      visibility: 'private' as const,
      name: 'Private Notes',
      activeSessionId: 'sess-alice-priv' as SessionId,
    };
    const aliceArchived = {
      ...aliceSharedRelease,
      id: 'bot:specialist:alice:arch' as BotId,
      isArchived: true,
      name: 'Old Bot',
      activeSessionId: 'sess-alice-arch' as SessionId,
    };
    const bobOwn = makeBot({
      id: 'bot:specialist:bob:qa' as BotId,
      ownerUserId: 'bob',
      name: 'Bob QA',
      activeSessionId: 'sess-bob-qa' as SessionId,
      machineId: 'machine-bob' as MachineId,
      createdAt: 300,
      updatedAt: 300,
    });

    const catalog = [alicePrimary, aliceSharedRelease, alicePrivate, aliceArchived, bobOwn];
    expect(listSharedSpecialistWorkspaceBots(catalog, 'bob').map((b) => b.id)).toEqual([
      aliceSharedRelease.id,
    ]);
    expect(listSharedSpecialistWorkspaceBots(catalog, 'alice').map((b) => b.id)).toEqual([
      bobOwn.id,
    ]);

    const sessions: SessionMeta[] = [
      {
        id: 'sess-alice-rel' as SessionId,
        machineId: 'machine-alice' as MachineId,
        userId: 'alice',
        createdAt: '2026-12-10T00:00:00.000Z',
        isArchived: false,
        bot: { version: 1, botId: aliceSharedRelease.id },
      } as SessionMeta,
      {
        id: 'sess-trigger-rel' as SessionId,
        machineId: 'machine-alice' as MachineId,
        userId: 'bob',
        createdAt: '2026-12-10T01:00:00.000Z',
        isArchived: false,
        bot: { version: 1, botId: aliceSharedRelease.id, contextKind: 'trigger' },
      } as SessionMeta,
      {
        id: 'sess-stale-or-other' as SessionId,
        machineId: 'machine-alice' as MachineId,
        userId: 'bob',
        createdAt: '2026-12-10T02:00:00.000Z',
        lastMessageAt: 2000,
        isArchived: false,
        bot: { version: 1, botId: aliceSharedRelease.id },
      } as SessionMeta,
    ];

    // Owner and teammates share the single active thread (`bot.activeSessionId`) of a shared Team Bot.
    expect(isSharedTeamBot(aliceSharedRelease)).toBe(true);
    expect(isSharedTeamBot(alicePrivate)).toBe(false);
    expect(isSharedTeamBot(aliceArchived)).toBe(false);
    expect(isSharedTeamBot(alicePrimary)).toBe(false);
    expect(isOwnedActivePrimaryBot(alicePrimary, 'alice')).toBe(true);
    expect(isOwnedActivePrimaryBot(alicePrimary, 'bob')).toBe(false);
    expect(isSharedTeamBotThread(aliceSharedRelease, sessions[0])).toBe(true);
    expect(isSharedTeamBotThread(aliceSharedRelease, sessions[1])).toBe(false);
    expect(isSharedTeamBotThread(aliceSharedRelease, sessions[2])).toBe(false);
    expect(resolveBotWorkItemsFlockBotId(aliceSharedRelease, sessions[0])).toBe(
      aliceSharedRelease.id
    );
    expect(resolveBotWorkItemsFlockBotId(aliceSharedRelease, sessions[2])).toBeNull();
    const sharedScope = resolveBotChildSessionScope(aliceSharedRelease, sessions[0])!;
    expect(sharedScope).toEqual({ kind: 'team_shared' });
    expect(isChildSessionInBotScope({ userId: 'bob' }, sharedScope)).toBe(true);
    const privateScope = resolveBotChildSessionScope(alicePrivate, sessions[0])!;
    expect(privateScope).toEqual({ kind: 'owner_only', ownerUserId: 'alice' });
    expect(isChildSessionInBotScope({ userId: 'bob' }, privateScope)).toBe(false);

    expect(canAccessBotSessionForUser(aliceSharedRelease, sessions[0], 'alice')).toEqual({
      allowed: true,
    });
    expect(canAccessBotSessionForUser(aliceSharedRelease, sessions[0], 'bob')).toEqual({
      allowed: true,
    });
    // Background contexts and non-active sessions stay owner-only.
    expect(canAccessBotSessionForUser(aliceSharedRelease, sessions[1], 'bob')).toEqual({
      allowed: false,
      reason: 'bot_owner_only',
    });
    expect(canAccessBotSessionForUser(aliceSharedRelease, sessions[2], 'bob')).toEqual({
      allowed: false,
      reason: 'bot_owner_only',
    });
    // Unauthenticated callers cannot access the shared thread.
    expect(canAccessBotSessionForUser(aliceSharedRelease, sessions[0], '')).toEqual({
      allowed: false,
      reason: 'bot_owner_only',
    });
    // Colleague Primary Bots stay strictly owner-only even on their active session.
    expect(
      canAccessBotSessionForUser(
        alicePrimary,
        {
          id: alicePrimary.activeSessionId,
          userId: 'alice',
          bot: { version: 1, botId: alicePrimary.id },
        },
        'bob'
      )
    ).toEqual({ allowed: false, reason: 'bot_owner_only' });
    // Switching back to private or archiving revokes teammate access to the shared thread immediately.
    expect(
      canAccessBotSessionForUser(
        { ...aliceSharedRelease, visibility: 'private' },
        sessions[0],
        'bob'
      )
    ).toEqual({ allowed: false, reason: 'bot_private' });
    expect(
      canAccessBotSessionForUser({ ...aliceSharedRelease, isArchived: true }, sessions[0], 'bob')
    ).toEqual({ allowed: false, reason: 'bot_archived' });
  });

  it('distinguishes discoverable colleague Primary Bots from direct-chat Bots, verifies botId ownership, and stores/prunes BotCollabRequest rows', () => {
    const flock = new FakeWorkspaceFlock();
    const wsId = 'ws-collab' as WorkspaceId;
    const alicePrimary = makeBot({
      id: derivePrimaryBotId(wsId, 'alice'),
      kind: 'primary',
      ownerUserId: 'alice',
      name: 'Alice Assistant',
      activeSessionId: 'sess-alice-primary' as SessionId,
      machineId: 'machine-alice' as MachineId,
    });
    const bobPrimary = makeBot({
      id: derivePrimaryBotId(wsId, 'bob'),
      kind: 'primary',
      ownerUserId: 'bob',
      name: 'Bob Assistant',
      activeSessionId: 'sess-bob-primary' as SessionId,
      machineId: 'machine-bob' as MachineId,
      createdAt: 110,
      updatedAt: 110,
    });
    const alicePrivate = makeBot({
      id: createSpecialistBotId('alice', 'priv1'),
      ownerUserId: 'alice',
      visibility: 'private',
      name: 'Alice Finance',
      activeSessionId: 'sess-alice-priv' as SessionId,
      machineId: 'machine-alice' as MachineId,
      createdAt: 120,
      updatedAt: 120,
    });
    const aliceShared = makeBot({
      id: createSpecialistBotId('alice', 'pub1'),
      ownerUserId: 'alice',
      name: 'Release Bot',
      activeSessionId: 'sess-alice-pub' as SessionId,
      machineId: 'machine-alice' as MachineId,
      createdAt: 130,
      updatedAt: 130,
    });
    const spoofedPrimary: WorkspaceBot = {
      ...alicePrimary,
      ownerUserId: 'mallory',
    };

    expect(verifyWorkspaceBotOwnership(alicePrimary, wsId)).toBe(true);
    expect(verifyWorkspaceBotOwnership(alicePrimary, 'ws-other')).toBe(false);
    expect(verifyWorkspaceBotOwnership(aliceShared, wsId)).toBe(true);
    expect(verifyWorkspaceBotOwnership(spoofedPrimary, wsId)).toBe(false);
    expect(verifyWorkspaceBot(alicePrimary, wsId)?.id).toBe(alicePrimary.id);
    expect(verifyWorkspaceBot(spoofedPrimary, wsId)).toBeNull();
    expect(verifyWorkspaceBot(alicePrimary, '' as WorkspaceId)).toBeNull();

    expect(canReadWorkspaceBot(alicePrimary, 'bob')).toBe(true);
    expect(canDirectChatWorkspaceBot(alicePrimary, 'bob')).toBe(false);
    expect(canDirectChatWorkspaceBot(alicePrimary, 'alice')).toBe(true);
    expect(canDirectChatWorkspaceBot(aliceShared, 'bob')).toBe(true);
    expect(canReadWorkspaceBot(alicePrivate, 'bob')).toBe(false);
    expect(canDirectChatWorkspaceBot(alicePrivate, 'bob')).toBe(false);

    const allBots = [alicePrimary, bobPrimary, alicePrivate, aliceShared];
    expect(listColleaguePrimaryWorkspaceBots(allBots, 'bob').map((b) => b.id)).toEqual([
      alicePrimary.id,
    ]);
    expect(listMentionableWorkspaceBots(allBots, 'bob').map((b) => b.id)).toEqual([
      alicePrimary.id,
      aliceShared.id,
    ]);
    expect(
      listMentionableWorkspaceBots(allBots, 'alice', { excludeBotId: aliceShared.id }).map(
        (b) => b.id
      )
    ).toEqual([bobPrimary.id, alicePrivate.id]);
    expect(
      listMentionableWorkspaceBots(allBots, 'alice', {
        includeOwnPrimary: true,
        includeColleaguePrimary: false,
      }).map((b) => b.id)
    ).toEqual([alicePrimary.id, alicePrivate.id, aliceShared.id]);
    expect(
      listMentionableWorkspaceBots(allBots, 'bob', {
        includeOwnPrimary: true,
        includeColleaguePrimary: false,
      }).map((b) => b.id)
    ).toEqual([bobPrimary.id, aliceShared.id]);

    const agentHeader = formatBotIncomingTriggerHeader(
      buildAgentMessageAuthor({ sessionId: 'sess-neo', turnId: 'turn-1', name: 'Neo' }),
      { sourceTitle: 'Swarm check', sourceIsBot: false }
    );
    expect(agentHeader).toContain(
      'Incoming trigger from another conversation (hidden from the user'
    );
    expect(agentHeader).toContain('Source Session: "Swarm check" (sess-neo), Neo');
    expect(agentHeader).toContain('lody_bot_send_message');

    const botTriggerHeader = formatBotIncomingTriggerHeader(
      buildAgentMessageAuthor({ sessionId: 'sess-bot', turnId: 'turn-2', name: 'Release Bot' }),
      { sourceTitle: 'Release Bot', sourceIsBot: true }
    );
    expect(botTriggerHeader).toContain('Incoming trigger from another Bot (hidden from the user');
    expect(botTriggerHeader).toContain('Source Bot: "Release Bot" (sess-bot), Release Bot');

    const externalTriggerHeader = formatBotIncomingTriggerHeader(
      buildExternalMessageAuthor({ source: 'webhook', label: 'Alert Hook' })
    );
    expect(externalTriggerHeader).toContain('Incoming trigger from an external source');
    expect(externalTriggerHeader).toContain('Source: Alert Hook');

    const reqPending = {
      v: 1,
      id: 'req-1',
      toBotId: alicePrimary.id,
      toOwnerUserId: 'alice',
      toBotName: alicePrimary.name,
      toOwnerName: 'Alice',
      fromUserId: 'bob',
      fromUserName: 'Bob',
      fromSessionId: 'sess-bob-primary' as SessionId,
      prompt: 'When is the Android release?',
      status: 'pending',
      createdAt: 1000,
      updatedAt: 1000,
    } satisfies BotCollabRequestDoc;
    const reqDoneOld: BotCollabRequestDoc = {
      ...reqPending,
      id: 'req-2',
      status: 'completed',
      replyText: 'Next Tuesday.',
      updatedAt: 2000,
      completedAt: 2000,
    };
    const reqRejectedNew: BotCollabRequestDoc = {
      ...reqPending,
      id: 'req-3',
      status: 'rejected',
      rejectionReason: 'Not finalized yet',
      updatedAt: 3000,
      completedAt: 3000,
    };

    const reqFlock = new FakeGenericFlock();
    expect(writeBotRequestToFlock(reqFlock, reqPending)).toBe(true);
    expect(writeBotRequestToFlock(reqFlock, reqPending)).toBe(false);
    expect(writeBotRequestToFlock(reqFlock, reqDoneOld)).toBe(true);
    expect(writeBotRequestToFlock(reqFlock, reqRejectedNew)).toBe(true);

    const scanned = readBotRequestsForBotFromFlock(reqFlock, alicePrimary.id);
    expect(Object.keys(scanned).sort()).toEqual(['req-1', 'req-2', 'req-3']);
    reqFlock.scanOptions.length = 0;
    expect(readBotRequestFromFlock(reqFlock, alicePrimary.id, 'req-2')).toEqual(reqDoneOld);
    expect(readBotRequestFromFlock(reqFlock, alicePrimary.id, 'missing')).toBeUndefined();
    expect(reqFlock.scanOptions).toEqual([
      { prefix: ['request', alicePrimary.id, 'req-2'] },
      { prefix: ['request', alicePrimary.id, 'missing'] },
    ]);
    expect(toRequesterVisibleCollabStatus('draft_ready')).toBe('running');
    expect(toRequesterVisibleCollabStatus('completed')).toBe('completed');

    const allRequests = readAllBotRequestsByBotFromFlock(reqFlock);
    expect(allRequests[alicePrimary.id]?.['req-2']).toMatchObject({
      status: 'completed',
      replyText: 'Next Tuesday.',
    });
    expect(Object.keys(allRequests)).toEqual([alicePrimary.id]);
    const afterRemoteDelete = applyBotRequestsFlockEvents(allRequests, [
      { key: botRequestsFlockKeys.request(alicePrimary.id, 'req-3') },
    ]);
    expect(afterRemoteDelete[alicePrimary.id]?.['req-3']).toBeUndefined();

    expect(
      normalizeBotCollabRequestDoc({ ...reqPending, status: 'completed', completedAt: 2000 })
    ).toBeUndefined();
    expect(
      normalizeBotCollabRequestDoc({ ...reqPending, status: 'failed', completedAt: 2000 })
    ).toBeUndefined();
    expect(
      normalizeBotCollabRequestDoc({ ...reqPending, status: 'running', decidedAt: 2000 })
    ).toBeUndefined();
    expect(
      normalizeBotCollabRequestDoc({ ...reqPending, status: 'draft_ready', decidedAt: 2000 })
    ).toBeUndefined();

    expect(selectPrunableCollabRequestIds(scanned, 1)).toEqual(['req-2']);
    expect(selectPrunableCollabRequestIds(scanned, 20, 10_000, 7_500)).toEqual(['req-2']);
    expect(deleteBotRequestFromFlock(reqFlock, alicePrimary.id, 'req-2')).toBe(true);
    expect(Object.keys(readBotRequestsForBotFromFlock(reqFlock, alicePrimary.id)).sort()).toEqual([
      'req-1',
      'req-3',
    ]);
  });

  it('deduplicates GitHub trigger repos and rejects mixed singular/plural repo fields', () => {
    const dedupedGitHub = ConnectorTriggerConfigSchema.parse({
      pluginId: 'github',
      repoFullNames: ['LodyAI/Lody', 'lodyai/lody', 'LodyAI/Sorbet'],
      events: ['issue.opened'],
    });
    expect(dedupedGitHub).toMatchObject({
      pluginId: 'github',
      repoFullNames: ['LodyAI/Lody', 'LodyAI/Sorbet'],
    });
    expect(
      ConnectorTriggerConfigSchema.safeParse({
        pluginId: 'github',
        repoFullName: 'LodyAI/Lody',
        repoFullNames: ['LodyAI/Lody'],
        events: ['issue.opened'],
      }).success
    ).toBe(false);
  });

  it('formats channel message prompts cleanly', () => {
    const formatted = formatBotChannelMessagePrompt({
      verifiedOwner: true,
      message: {
        ref: {
          pluginId: 'feishu',
          connectionId: 'conn_feishu_1',
          conversationKey: 'p2p:tenant_1:ou_owner_1',
          tenantKey: 'tenant_1',
          chatId: 'oc_1',
          chatType: 'p2p',
          senderId: 'ou_owner_1',
          messageId: 'om_1',
        },
        occurredAt: 1_700_000_000_000,
        text: '帮我处理第二个 PR 的 CI 问题',
        messageType: 'text',
      },
    });
    expect(formatted.startsWith('<bot_channel_message>')).toBe(true);
    const headerJson = formatted.slice(
      '<bot_channel_message>'.length,
      formatted.indexOf('</bot_channel_message>')
    );
    expect(JSON.parse(headerJson)).toMatchObject({
      v: 1,
      pluginId: 'feishu',
      connectionId: 'conn_feishu_1',
      verifiedOwner: true,
    });
    expect(formatted.endsWith('\n帮我处理第二个 PR 的 CI 问题')).toBe(true);
  });

  it('stores, reads, lists, and deletes memoryRepo rows while ignoring invalid or mismatched entries', () => {
    const flock = new FakeWorkspaceFlock();
    const repoA = {
      v: 1 as const,
      id: 'ops-runbook',
      name: 'Ops Runbook',
      ownerUserId: 'user-1',
      visibility: 'workspace' as const,
      storage: { kind: 'local' as const, machineId: 'machine-1' as MachineId },
      createdAt: 200,
      updatedAt: 200,
      revision: 1,
    };
    const repoB = {
      v: 1 as const,
      id: 'alpha-notes',
      name: 'Alpha Notes',
      ownerUserId: 'user-2',
      visibility: 'private' as const,
      storage: { kind: 'cloud' as const },
      createdAt: 100,
      updatedAt: 150,
      revision: 2,
    };

    expect(writeMemoryRepoToFlock(flock, repoA)).toBe(true);
    expect(writeMemoryRepoToFlock(flock, repoA)).toBe(false);
    expect(writeMemoryRepoToFlock(flock, repoB)).toBe(true);
    flock.set(workspaceFlockKeys.memoryRepo('wrong-key'), { ...repoA, id: 'ops-runbook' });
    flock.set(['memoryRepo', '../bad'] as unknown as WorkspaceFlockKey, repoA);

    expect(readMemoryRepoFromFlock(flock, 'ops-runbook')).toEqual(repoA);
    expect(readMemoryRepoFromFlock(flock, 'wrong-key')).toBeUndefined();
    expect(readMemoryRepoFromFlock(flock, '../bad')).toBeUndefined();
    expect(readMemoryReposFromFlock(flock)).toEqual([repoB, repoA]);
    expect(listWorkspaceMemoryRepos(readWorkspaceFlockRowsFromFlock(flock))).toEqual([
      repoA,
      repoB,
    ]);

    expect(deleteMemoryRepoFromFlock(flock, 'ops-runbook')).toBe(true);
    expect(deleteMemoryRepoFromFlock(flock, 'ops-runbook')).toBe(false);
    expect(deleteMemoryRepoFromFlock(flock, '../bad')).toBe(false);
    expect(readMemoryReposFromFlock(flock)).toEqual([repoB]);
  });

  it('fails closed in findManagedActiveWorkspaceBot and selects ACP systemPrompt-capable agents in selectBotAgentConfig', () => {
    const wsId = 'ws-verify-1' as WorkspaceId;
    const ownedSpecId = createSpecialistBotId('user-1', 'discord');
    const archivedSpecId = createSpecialistBotId('user-1', 'old');
    const forgedSpecId = 'bot:spec:user-2:forged' as BotId;
    const bots = [
      makeBot({ id: ownedSpecId, ownerUserId: 'user-1', name: 'Discord Ops' }),
      makeBot({ id: archivedSpecId, ownerUserId: 'user-1', name: 'Old Ops', isArchived: true }),
      makeBot({ id: forgedSpecId, ownerUserId: 'user-1', name: 'Forged' }),
    ];

    expect(findManagedActiveWorkspaceBot(bots, ownedSpecId, wsId, 'user-1')?.id).toBe(ownedSpecId);
    expect(findManagedActiveWorkspaceBot(bots, ownedSpecId, undefined, 'user-1')).toBeNull();
    expect(findManagedActiveWorkspaceBot(bots, ownedSpecId, wsId, 'user-2')).toBeNull();
    expect(findManagedActiveWorkspaceBot(bots, archivedSpecId, wsId, 'user-1')).toBeNull();
    expect(findManagedActiveWorkspaceBot(bots, forgedSpecId, wsId, 'user-1')).toBeNull();

    const m1 = 'machine-1' as MachineId;
    const sorbet: AgentConfigMeta = {
      id: 'cfg-sorbet' as AgentConfigId,
      machineId: m1,
      name: 'Lody Agent',
      description: '',
      cliType: 'builtin',
      agentType: 'sorbet',
      env: {},
    };
    const claude: AgentConfigMeta = {
      id: 'cfg-claude' as AgentConfigId,
      machineId: m1,
      name: 'Claude Code',
      description: '',
      cliType: 'builtin',
      agentType: 'claude',
      env: {},
    };
    const customAcp: AgentConfigMeta = {
      id: 'cfg-custom' as AgentConfigId,
      machineId: m1,
      name: 'Custom ACP',
      description: '',
      cliType: 'custom',
      agentType: 'my-acp-agent',
      env: {},
    };
    const unsupportedBuiltin: AgentConfigMeta = {
      id: 'cfg-bub' as AgentConfigId,
      machineId: m1,
      name: 'Bub',
      description: '',
      cliType: 'builtin',
      agentType: 'bub',
      env: {},
    };
    const e2eAgent: AgentConfigMeta = {
      id: 'cfg-e2e' as AgentConfigId,
      machineId: m1,
      name: 'E2E',
      description: '',
      cliType: 'custom',
      agentType: 'custom-e2e-bot',
      env: {},
    };

    // Known ACP systemPrompt-capable builtins and custom ACP adapters are allowed directly.
    expect(
      selectBotAgentConfig([claude, sorbet], { machineId: m1, agentConfigId: claude.id })
    ).toEqual({
      agentConfig: claude,
      fallbackAgentConfigId: claude.id,
    });
    expect(
      selectBotAgentConfig([customAcp], { machineId: m1, agentConfigId: customAcp.id })
    ).toEqual({
      agentConfig: customAcp,
      fallbackAgentConfigId: customAcp.id,
    });
    // Fallback without a matching bound config prefers Lody Agent first, then any supported agent.
    expect(selectBotAgentConfig([claude, sorbet], { machineId: m1 })).toEqual({
      agentConfig: sorbet,
      fallbackAgentConfigId: sorbet.id,
    });
    expect(selectBotAgentConfig([claude], { machineId: m1 })).toEqual({
      agentConfig: claude,
      fallbackAgentConfigId: claude.id,
    });
    // When a capability probe explicitly reports systemPrompt: false, the bound ID is rejected/dropped.
    expect(
      selectBotAgentConfig(
        [claude, sorbet],
        { machineId: m1, agentConfigId: claude.id },
        { capabilitiesByConfigId: { [claude.id]: { systemPrompt: false } } }
      )
    ).toEqual({
      agentConfig: sorbet,
      fallbackAgentConfigId: sorbet.id,
    });
    expect(
      selectBotAgentConfig(
        [claude],
        { machineId: m1, agentConfigId: claude.id },
        { capabilitiesByConfigId: { [claude.id]: { systemPrompt: false } } }
      )
    ).toEqual({
      agentConfig: undefined,
      fallbackAgentConfigId: undefined,
    });
    // Unknown builtins are rejected until probed with systemPrompt: true.
    expect(
      selectBotAgentConfig([unsupportedBuiltin], {
        machineId: m1,
        agentConfigId: unsupportedBuiltin.id,
      })
    ).toEqual({
      agentConfig: undefined,
      fallbackAgentConfigId: undefined,
    });
    expect(
      selectBotAgentConfig(
        [unsupportedBuiltin],
        { machineId: m1, agentConfigId: unsupportedBuiltin.id },
        { capabilitiesByConfigId: { [unsupportedBuiltin.id]: { systemPrompt: true } } }
      )
    ).toEqual({
      agentConfig: unsupportedBuiltin,
      fallbackAgentConfigId: unsupportedBuiltin.id,
    });
    // Scripted E2E agents remain gated behind allowE2eScripted.
    expect(selectBotAgentConfig([e2eAgent], { machineId: m1, agentConfigId: e2eAgent.id })).toEqual(
      {
        agentConfig: undefined,
        fallbackAgentConfigId: undefined,
      }
    );
    expect(
      selectBotAgentConfig(
        [e2eAgent],
        { machineId: m1, agentConfigId: e2eAgent.id },
        { allowE2eScripted: true }
      )
    ).toEqual({
      agentConfig: e2eAgent,
      fallbackAgentConfigId: e2eAgent.id,
    });
  });
});
