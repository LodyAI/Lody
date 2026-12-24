import {
  normalizeWorkspaceProject,
  type WorkspaceProject,
  type ProjectId,
} from './workspace-project';
import { normalizeAgentRole, serializeAgentRoleRow, type AgentRole } from './agent-role';
import type { AgentRoleId, BotId, McpServerId, WorkspaceId } from './ids';
import { normalizeWorkspaceBot, type WorkspaceBot } from './workspace-bot';
import {
  normalizeBotWorkItemDoc,
  normalizeWorkItemId,
  type BotWorkItemDoc,
} from './bot-work-items';
import { normalizeBotTriggerDoc, type BotTriggerDoc } from './bot-triggers';
import {
  normalizeBotConnectionDoc,
  toBotConnectionFlockProjection,
  type BotConnectionDoc,
} from './bot-connectors';
import {
  normalizeBotCollabRequestDoc,
  normalizeBotCollabRequestId,
  type BotCollabRequestDoc,
} from './bot-requests';
import {
  isValidMemoryRepoId,
  normalizeMemoryRepoDoc,
  type MemoryRepoDoc,
  type MemoryRepoId,
} from './memory-repo';
import {
  isWorkspaceMcpServerMeta,
  isProjectMcpKey,
  normalizeProjectMcpDefault,
  type ProjectMcpDefault,
  type WorkspaceMcpServerMeta,
} from './workspace-mcp';
import { assertPublicMcpServer, publicMcpServer } from './mcp-authentication';
import { comparePinSections, normalizePinSection, type PinSection } from './pinned-sections';
import {
  normalizeMemberGitIdentityPreference,
  serializeMemberGitIdentityRow,
  type MemberGitIdentityPreference,
} from './git-commit-identity';

export const WORKSPACE_FLOCK_DOC_STREAM_SEGMENT = 'wf';
const WORKSPACE_FLOCK_DOC_NAME = 'workspace';

export const getWorkspaceFlockDocId = (workspaceId: WorkspaceId): string =>
  `${workspaceId}:${WORKSPACE_FLOCK_DOC_STREAM_SEGMENT}:${WORKSPACE_FLOCK_DOC_NAME}`;

export type WorkspaceFlockMcpServerKey = ['mcpServer', McpServerId];
export type WorkspaceFlockAgentRoleKey = ['agentRole', AgentRoleId];
export type WorkspaceFlockProjectKey = ['project', ProjectId];
export type WorkspaceFlockProjectMcpDefaultKey = ['projectMcpDefault', string];
export type WorkspaceFlockPinSectionKey = ['pinSection', string];
export type WorkspaceFlockGitIdentityKey = ['gitId', string];
export type WorkspaceFlockBotKey = ['bot', BotId];
export type WorkspaceFlockBotWorkItemKey = ['botWorkItem', BotId, string];
export type WorkspaceFlockBotTriggerKey = ['botTrigger', BotId, string];
export type WorkspaceFlockBotConnectionKey = ['botConnection', BotId, string];
export type WorkspaceFlockBotRequestKey = ['botRequest', BotId, string];
export type WorkspaceFlockMemoryRepoKey = ['memoryRepo', MemoryRepoId];
export type WorkspaceFlockKey =
  | WorkspaceFlockPinSectionKey
  | WorkspaceFlockProjectKey
  | WorkspaceFlockMcpServerKey
  | WorkspaceFlockAgentRoleKey
  | WorkspaceFlockProjectMcpDefaultKey
  | WorkspaceFlockGitIdentityKey
  | WorkspaceFlockBotKey
  | WorkspaceFlockBotWorkItemKey
  | WorkspaceFlockBotTriggerKey
  | WorkspaceFlockBotConnectionKey
  | WorkspaceFlockBotRequestKey
  | WorkspaceFlockMemoryRepoKey;

/**
 * Every family stored in the one workspace document.
 *
 * Agent Roles share this document with the MCP catalog rather than getting a
 * document of their own, and private/workspace Roles share one family rather
 * than two: sharing a Role is then an ordinary update of its own row, with no
 * data moved between documents and no window where a Role exists in both or
 * neither.
 */
export const WORKSPACE_FLOCK_ROW_FAMILIES = [
  'mcpServer',
  'agentRole',
  'project',
  'projectMcpDefault',
  'pinSection',
  'gitId',
  'bot',
  'botWorkItem',
  'botTrigger',
  'botConnection',
  'botRequest',
  'memoryRepo',
] as const;

export const workspaceFlockKeys = {
  project: (id: ProjectId): WorkspaceFlockProjectKey => ['project', id],
  projectMcpDefault: (projectKey: string): WorkspaceFlockProjectMcpDefaultKey => [
    'projectMcpDefault',
    projectKey,
  ],
  mcpServer: (id: McpServerId): WorkspaceFlockMcpServerKey => ['mcpServer', id],
  agentRole: (id: AgentRoleId): WorkspaceFlockAgentRoleKey => ['agentRole', id],
  pinSection: (id: string): WorkspaceFlockPinSectionKey => ['pinSection', id],
  gitId: (userId: string): WorkspaceFlockGitIdentityKey => ['gitId', userId],
  bot: (id: BotId): WorkspaceFlockBotKey => ['bot', id],
  botWorkItem: (botId: BotId, workItemId: string): WorkspaceFlockBotWorkItemKey => [
    'botWorkItem',
    botId,
    workItemId,
  ],
  botTrigger: (botId: BotId, triggerId: string): WorkspaceFlockBotTriggerKey => [
    'botTrigger',
    botId,
    triggerId,
  ],
  botConnection: (botId: BotId, connectionId: string): WorkspaceFlockBotConnectionKey => [
    'botConnection',
    botId,
    connectionId,
  ],
  botRequest: (botId: BotId, requestId: string): WorkspaceFlockBotRequestKey => [
    'botRequest',
    botId,
    requestId,
  ],
  memoryRepo: (id: MemoryRepoId): WorkspaceFlockMemoryRepoKey => ['memoryRepo', id],
} as const;

export type ParsedWorkspaceFlockKey =
  | { kind: 'pinSection'; key: WorkspaceFlockPinSectionKey; sectionId: string }
  | { kind: 'project'; key: WorkspaceFlockProjectKey; projectId: ProjectId }
  | { kind: 'projectMcpDefault'; key: WorkspaceFlockProjectMcpDefaultKey; projectKey: string }
  | {
      kind: 'mcpServer';
      key: WorkspaceFlockMcpServerKey;
      mcpServerId: McpServerId;
    }
  | {
      kind: 'agentRole';
      key: WorkspaceFlockAgentRoleKey;
      agentRoleId: AgentRoleId;
    }
  | {
      kind: 'gitId';
      key: WorkspaceFlockGitIdentityKey;
      userId: string;
    }
  | {
      kind: 'bot';
      key: WorkspaceFlockBotKey;
      botId: BotId;
    }
  | {
      kind: 'botWorkItem';
      key: WorkspaceFlockBotWorkItemKey;
      botId: BotId;
      workItemId: string;
    }
  | {
      kind: 'botTrigger';
      key: WorkspaceFlockBotTriggerKey;
      botId: BotId;
      triggerId: string;
    }
  | {
      kind: 'botConnection';
      key: WorkspaceFlockBotConnectionKey;
      botId: BotId;
      connectionId: string;
    }
  | {
      kind: 'botRequest';
      key: WorkspaceFlockBotRequestKey;
      botId: BotId;
      requestId: string;
    }
  | {
      kind: 'memoryRepo';
      key: WorkspaceFlockMemoryRepoKey;
      memoryRepoId: MemoryRepoId;
    };

export const parseWorkspaceFlockKey = (
  key: readonly unknown[]
): ParsedWorkspaceFlockKey | undefined => {
  if (key.length === 3 && typeof key[1] === 'string' && typeof key[2] === 'string') {
    const botIdRaw = key[1].trim();
    const itemIdRaw = key[2].trim();
    if (!botIdRaw || !itemIdRaw) return undefined;
    const botId = botIdRaw as BotId;
    if (key[0] === 'botWorkItem') {
      const workItemId = normalizeWorkItemId(itemIdRaw);
      if (!workItemId) return undefined;
      return {
        kind: 'botWorkItem',
        key: workspaceFlockKeys.botWorkItem(botId, workItemId),
        botId,
        workItemId,
      };
    }
    if (key[0] === 'botTrigger') {
      return {
        kind: 'botTrigger',
        key: workspaceFlockKeys.botTrigger(botId, itemIdRaw),
        botId,
        triggerId: itemIdRaw,
      };
    }
    if (key[0] === 'botConnection') {
      return {
        kind: 'botConnection',
        key: workspaceFlockKeys.botConnection(botId, itemIdRaw),
        botId,
        connectionId: itemIdRaw,
      };
    }
    if (key[0] === 'botRequest') {
      const requestId = normalizeBotCollabRequestId(itemIdRaw);
      if (!requestId) return undefined;
      return {
        kind: 'botRequest',
        key: workspaceFlockKeys.botRequest(botId, requestId),
        botId,
        requestId,
      };
    }
    return undefined;
  }
  if (key.length !== 2 || typeof key[1] !== 'string') {
    return undefined;
  }
  const id = key[1].trim();
  if (!id) {
    return undefined;
  }
  if (key[0] === 'pinSection') {
    return { kind: 'pinSection', key: workspaceFlockKeys.pinSection(id), sectionId: id };
  }
  if (key[0] === 'project') {
    const projectId = id as ProjectId;
    return { kind: 'project', key: workspaceFlockKeys.project(projectId), projectId };
  }
  if (key[0] === 'projectMcpDefault' && isProjectMcpKey(id)) {
    return {
      kind: 'projectMcpDefault',
      key: workspaceFlockKeys.projectMcpDefault(id),
      projectKey: id,
    };
  }
  if (key[0] === 'mcpServer') {
    const mcpServerId = id as McpServerId;
    return { kind: 'mcpServer', key: workspaceFlockKeys.mcpServer(mcpServerId), mcpServerId };
  }
  if (key[0] === 'agentRole') {
    const agentRoleId = id as AgentRoleId;
    return { kind: 'agentRole', key: workspaceFlockKeys.agentRole(agentRoleId), agentRoleId };
  }
  if (key[0] === 'gitId') {
    return { kind: 'gitId', key: workspaceFlockKeys.gitId(id), userId: id };
  }
  if (key[0] === 'bot') {
    const botId = id as BotId;
    return { kind: 'bot', key: workspaceFlockKeys.bot(botId), botId };
  }
  if (key[0] === 'memoryRepo' && isValidMemoryRepoId(id)) {
    return { kind: 'memoryRepo', key: workspaceFlockKeys.memoryRepo(id), memoryRepoId: id };
  }
  return undefined;
};

export type WorkspaceFlockMcpServerRow = {
  key: WorkspaceFlockMcpServerKey;
  value: WorkspaceMcpServerMeta;
};
export type WorkspaceFlockAgentRoleRow = {
  key: WorkspaceFlockAgentRoleKey;
  value: AgentRole;
};
export type WorkspaceFlockProjectRow = { key: WorkspaceFlockProjectKey; value: WorkspaceProject };
export type WorkspaceFlockProjectMcpDefaultRow = {
  key: WorkspaceFlockProjectMcpDefaultKey;
  value: ProjectMcpDefault;
};
export type WorkspaceFlockPinSectionRow = { key: WorkspaceFlockPinSectionKey; value: PinSection };
export type WorkspaceFlockGitIdentityRow = {
  key: WorkspaceFlockGitIdentityKey;
  value: MemberGitIdentityPreference;
};
export type WorkspaceFlockBotRow = {
  key: WorkspaceFlockBotKey;
  value: WorkspaceBot;
};
export type WorkspaceFlockBotWorkItemRow = {
  key: WorkspaceFlockBotWorkItemKey;
  value: BotWorkItemDoc;
};
export type WorkspaceFlockBotTriggerRow = {
  key: WorkspaceFlockBotTriggerKey;
  value: BotTriggerDoc;
};
export type WorkspaceFlockBotConnectionRow = {
  key: WorkspaceFlockBotConnectionKey;
  value: BotConnectionDoc;
};
export type WorkspaceFlockBotRequestRow = {
  key: WorkspaceFlockBotRequestKey;
  value: BotCollabRequestDoc;
};
export type WorkspaceFlockMemoryRepoRow = {
  key: WorkspaceFlockMemoryRepoKey;
  value: MemoryRepoDoc;
};
export type WorkspaceFlockRow =
  | WorkspaceFlockPinSectionRow
  | WorkspaceFlockProjectRow
  | WorkspaceFlockMcpServerRow
  | WorkspaceFlockAgentRoleRow
  | WorkspaceFlockProjectMcpDefaultRow
  | WorkspaceFlockGitIdentityRow
  | WorkspaceFlockBotRow
  | WorkspaceFlockBotWorkItemRow
  | WorkspaceFlockBotTriggerRow
  | WorkspaceFlockBotConnectionRow
  | WorkspaceFlockBotRequestRow
  | WorkspaceFlockMemoryRepoRow;
export type WorkspaceFlockRowId = string & { __brand: 'WorkspaceFlockRowId' };
export type WorkspaceFlockRowMap = Record<WorkspaceFlockRowId, WorkspaceFlockRow>;

export type WorkspaceFlockScanRow = {
  readonly key: readonly unknown[];
  readonly value?: unknown;
};
export type WorkspaceFlockEvent = WorkspaceFlockScanRow;
export type WorkspaceFlockScanOptions = { readonly prefix?: readonly unknown[] };
export type WorkspaceFlockReadableFlock = {
  scan(options?: WorkspaceFlockScanOptions): Iterable<WorkspaceFlockScanRow>;
};
export type WorkspaceFlockWritableFlock = WorkspaceFlockReadableFlock & {
  set(key: WorkspaceFlockKey, value: unknown, timestamp?: number): void;
  delete(key: WorkspaceFlockKey, timestamp?: number): void;
  commit(): void;
};

export const serializeWorkspaceFlockKey = (key: WorkspaceFlockKey): WorkspaceFlockRowId =>
  JSON.stringify(key) as WorkspaceFlockRowId;

export const parseWorkspaceFlockRow = (
  key: readonly unknown[],
  value: unknown
): WorkspaceFlockRow | undefined => {
  const parsedKey = parseWorkspaceFlockKey(key);
  if (!parsedKey) {
    return undefined;
  }
  if (parsedKey.kind === 'pinSection') {
    const section = normalizePinSection(value);
    return section?.id === parsedKey.sectionId ? { key: parsedKey.key, value: section } : undefined;
  }
  if (parsedKey.kind === 'project') {
    const project = normalizeWorkspaceProject(value);
    return project?.id === parsedKey.projectId ? { key: parsedKey.key, value: project } : undefined;
  }
  if (parsedKey.kind === 'projectMcpDefault') {
    const preference = normalizeProjectMcpDefault(value);
    return preference ? { key: parsedKey.key, value: preference } : undefined;
  }
  if (parsedKey.kind === 'mcpServer') {
    if (!isWorkspaceMcpServerMeta(value) || value.id !== parsedKey.mcpServerId) {
      return undefined;
    }
    return { key: parsedKey.key, value: publicMcpServer(value) };
  }
  if (parsedKey.kind === 'gitId') {
    const preference = normalizeMemberGitIdentityPreference(value);
    return preference ? { key: parsedKey.key, value: preference } : undefined;
  }
  if (parsedKey.kind === 'bot') {
    const bot = normalizeWorkspaceBot(value);
    return bot?.id === parsedKey.botId ? { key: parsedKey.key, value: bot } : undefined;
  }
  if (parsedKey.kind === 'botWorkItem') {
    const workItem = normalizeBotWorkItemDoc(value, parsedKey.workItemId);
    return workItem?.id === parsedKey.workItemId
      ? { key: parsedKey.key, value: workItem }
      : undefined;
  }
  if (parsedKey.kind === 'botTrigger') {
    const trigger = normalizeBotTriggerDoc(value, parsedKey.triggerId);
    return trigger?.id === parsedKey.triggerId ? { key: parsedKey.key, value: trigger } : undefined;
  }
  if (parsedKey.kind === 'botConnection') {
    const connection = normalizeBotConnectionDoc(value, parsedKey.connectionId);
    return connection?.id === parsedKey.connectionId
      ? { key: parsedKey.key, value: connection }
      : undefined;
  }
  if (parsedKey.kind === 'botRequest') {
    const request = normalizeBotCollabRequestDoc(value, parsedKey.requestId);
    return request && request.id === parsedKey.requestId && request.toBotId === parsedKey.botId
      ? { key: parsedKey.key, value: request }
      : undefined;
  }
  if (parsedKey.kind === 'memoryRepo') {
    const repo = normalizeMemoryRepoDoc(value);
    return repo?.id === parsedKey.memoryRepoId ? { key: parsedKey.key, value: repo } : undefined;
  }
  // Normalized rather than merely validated: an option key an older client
  // should never have written must not survive into a Session config just
  // because it is already in the document.
  const role = normalizeAgentRole(value);
  if (!role || role.id !== parsedKey.agentRoleId) {
    return undefined;
  }
  return { key: parsedKey.key, value: role };
};

const isMcpServerRow = (row: WorkspaceFlockRow): row is WorkspaceFlockMcpServerRow =>
  row.key[0] === 'mcpServer';

const isAgentRoleRow = (row: WorkspaceFlockRow): row is WorkspaceFlockAgentRoleRow =>
  row.key[0] === 'agentRole';

const isGitIdentityRow = (row: WorkspaceFlockRow): row is WorkspaceFlockGitIdentityRow =>
  row.key[0] === 'gitId';

const isBotRow = (row: WorkspaceFlockRow): row is WorkspaceFlockBotRow => row.key[0] === 'bot';

const isBotRequestRow = (row: WorkspaceFlockRow): row is WorkspaceFlockBotRequestRow =>
  row.key[0] === 'botRequest';

const isMemoryRepoRow = (row: WorkspaceFlockRow): row is WorkspaceFlockMemoryRepoRow =>
  row.key[0] === 'memoryRepo';

export const readWorkspaceFlockRowsFromFlock = (
  flock: WorkspaceFlockReadableFlock
): WorkspaceFlockRowMap => {
  const rows: WorkspaceFlockRowMap = {};
  for (const family of WORKSPACE_FLOCK_ROW_FAMILIES) {
    for (const row of flock.scan({ prefix: [family] })) {
      const parsed = parseWorkspaceFlockRow(row.key, row.value);
      if (parsed) {
        rows[serializeWorkspaceFlockKey(parsed.key)] = parsed;
      }
    }
  }
  return rows;
};

export const getWorkspaceMcpCatalog = (
  rows: WorkspaceFlockRowMap
): Record<McpServerId, WorkspaceMcpServerMeta> => {
  const catalog = {} as Record<McpServerId, WorkspaceMcpServerMeta>;
  for (const row of Object.values(rows)) {
    if (isMcpServerRow(row)) {
      catalog[row.key[1]] = row.value;
    }
  }
  return catalog;
};

export const listWorkspaceMcpServers = (rows: WorkspaceFlockRowMap): WorkspaceMcpServerMeta[] =>
  Object.values(rows)
    .filter(isMcpServerRow)
    .map((row) => row.value)
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));

export const listWorkspaceAgentRoles = (rows: WorkspaceFlockRowMap): AgentRole[] =>
  Object.values(rows)
    .filter(isAgentRoleRow)
    .map((row) => row.value)
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));

const workspaceFlockRowsEqual = (
  left: WorkspaceFlockRow | undefined,
  right: WorkspaceFlockRow | undefined
): boolean => {
  if (left === right) return true;
  if (!left || !right) return false;
  return JSON.stringify(left) === JSON.stringify(right);
};

export const writeWorkspaceMcpServerToFlock = (
  flock: WorkspaceFlockWritableFlock,
  entry: WorkspaceMcpServerMeta
): boolean => {
  assertPublicMcpServer(entry);
  return writeWorkspaceFlockRow(flock, workspaceFlockKeys.mcpServer(entry.id), entry);
};

export const deleteWorkspaceMcpServerFromFlock = (
  flock: WorkspaceFlockWritableFlock,
  id: McpServerId
): boolean => deleteWorkspaceFlockRow(flock, workspaceFlockKeys.mcpServer(id));

export const writeWorkspaceAgentRoleToFlock = (
  flock: WorkspaceFlockWritableFlock,
  role: AgentRole
): boolean => writeWorkspaceFlockRow(flock, workspaceFlockKeys.agentRole(role.id), role);

export const deleteWorkspaceAgentRoleFromFlock = (
  flock: WorkspaceFlockWritableFlock,
  id: AgentRoleId
): boolean => deleteWorkspaceFlockRow(flock, workspaceFlockKeys.agentRole(id));

const writeWorkspaceFlockRow = (
  flock: WorkspaceFlockWritableFlock,
  key: WorkspaceFlockKey,
  value: unknown
): boolean => {
  const row = parseWorkspaceFlockRow(key, value);
  if (!row) {
    return false;
  }
  const rowId = serializeWorkspaceFlockKey(row.key);
  const previous = readSingleRow(flock, row.key)[rowId];
  if (workspaceFlockRowsEqual(previous, row)) {
    return false;
  }
  flock.set(
    row.key,
    isAgentRoleRow(row)
      ? serializeAgentRoleRow(row.value)
      : isGitIdentityRow(row)
        ? serializeMemberGitIdentityRow(row.value)
        : row.value
  );
  flock.commit();
  return true;
};

const deleteWorkspaceFlockRow = (
  flock: WorkspaceFlockWritableFlock,
  key: WorkspaceFlockKey
): boolean => {
  const rowId = serializeWorkspaceFlockKey(key);
  if (!readSingleRow(flock, key)[rowId]) {
    return false;
  }
  flock.delete(key);
  flock.commit();
  return true;
};

export const applyWorkspaceFlockRowEvents = (
  previous: WorkspaceFlockRowMap,
  events: readonly WorkspaceFlockEvent[]
): WorkspaceFlockRowMap => {
  let next: WorkspaceFlockRowMap | null = null;
  const mutableNext = (): WorkspaceFlockRowMap => {
    next ??= { ...previous };
    return next;
  };

  for (const event of events) {
    const parsedKey = parseWorkspaceFlockKey(event.key);
    if (!parsedKey) continue;
    const rowId = serializeWorkspaceFlockKey(parsedKey.key);
    const current = next ?? previous;
    if (event.value === undefined) {
      if (Object.prototype.hasOwnProperty.call(current, rowId)) {
        delete mutableNext()[rowId];
      }
      continue;
    }
    const parsed = parseWorkspaceFlockRow(event.key, event.value);
    if (!parsed) {
      if (Object.prototype.hasOwnProperty.call(current, rowId)) {
        delete mutableNext()[rowId];
      }
      continue;
    }
    if (!workspaceFlockRowsEqual(current[rowId], parsed)) {
      mutableNext()[rowId] = parsed;
    }
  }
  return next ?? previous;
};

const readSingleRow = (
  flock: WorkspaceFlockReadableFlock,
  key: WorkspaceFlockKey
): WorkspaceFlockRowMap => {
  const rows: WorkspaceFlockRowMap = {};
  for (const candidate of flock.scan({ prefix: key })) {
    const row = parseWorkspaceFlockRow(candidate.key, candidate.value);
    if (row) rows[serializeWorkspaceFlockKey(row.key)] = row;
  }
  return rows;
};

export const listWorkspaceProjects = (rows: WorkspaceFlockRowMap): WorkspaceProject[] =>
  Object.values(rows)
    .filter((row): row is WorkspaceFlockProjectRow => row.key[0] === 'project')
    .map((row) => row.value)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
export const writeWorkspaceProjectToFlock = (
  flock: WorkspaceFlockWritableFlock,
  project: WorkspaceProject
): boolean => writeWorkspaceFlockRow(flock, workspaceFlockKeys.project(project.id), project);
export const deleteWorkspaceProjectFromFlock = (
  flock: WorkspaceFlockWritableFlock,
  id: ProjectId
): boolean => deleteWorkspaceFlockRow(flock, workspaceFlockKeys.project(id));

export const getProjectMcpDefaults = (
  rows: WorkspaceFlockRowMap
): Record<string, ProjectMcpDefault> => {
  const defaults: Record<string, ProjectMcpDefault> = {};
  for (const row of Object.values(rows)) {
    if (isProjectMcpDefaultRow(row)) defaults[row.key[1]] = row.value;
  }
  return defaults;
};

const isProjectMcpDefaultRow = (
  row: WorkspaceFlockRow
): row is WorkspaceFlockProjectMcpDefaultRow => row.key[0] === 'projectMcpDefault';

const isPinSectionRow = (row: WorkspaceFlockRow): row is WorkspaceFlockPinSectionRow =>
  row.key[0] === 'pinSection';

/** User pin sections in display order. */
export const listWorkspacePinSections = (rows: WorkspaceFlockRowMap): PinSection[] =>
  Object.values(rows)
    .filter(isPinSectionRow)
    .map((row) => row.value)
    .sort(comparePinSections);

export const getWorkspaceMemberGitIdentities = (
  rows: WorkspaceFlockRowMap
): Record<string, MemberGitIdentityPreference> => {
  const preferences: Record<string, MemberGitIdentityPreference> = {};
  for (const row of Object.values(rows)) {
    if (isGitIdentityRow(row)) {
      preferences[row.key[1]] = row.value;
    }
  }
  return preferences;
};

export const getWorkspaceMemberGitIdentity = (
  rows: WorkspaceFlockRowMap,
  userId: string
): MemberGitIdentityPreference | undefined => {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return undefined;
  const row = rows[serializeWorkspaceFlockKey(workspaceFlockKeys.gitId(normalizedUserId))];
  return row && isGitIdentityRow(row) ? row.value : undefined;
};

export const readWorkspaceMemberGitIdentityFromFlock = (
  flock: WorkspaceFlockReadableFlock,
  userId: string
): MemberGitIdentityPreference | undefined => {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return undefined;
  const key = workspaceFlockKeys.gitId(normalizedUserId);
  return getWorkspaceMemberGitIdentity(readSingleRow(flock, key), normalizedUserId);
};

export const writeWorkspaceMemberGitIdentityToFlock = (
  flock: WorkspaceFlockWritableFlock,
  userId: string,
  preference: MemberGitIdentityPreference
): boolean => {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return false;
  return writeWorkspaceFlockRow(flock, workspaceFlockKeys.gitId(normalizedUserId), preference);
};

export const deleteWorkspaceMemberGitIdentityFromFlock = (
  flock: WorkspaceFlockWritableFlock,
  userId: string
): boolean => {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return false;
  return deleteWorkspaceFlockRow(flock, workspaceFlockKeys.gitId(normalizedUserId));
};

export const listWorkspaceBots = (rows: WorkspaceFlockRowMap): WorkspaceBot[] =>
  Object.values(rows)
    .filter(isBotRow)
    .map((row) => row.value)
    .sort((left, right) => left.createdAt - right.createdAt || left.name.localeCompare(right.name));

export const readWorkspaceBotFromFlock = (
  flock: WorkspaceFlockReadableFlock,
  botId: BotId
): WorkspaceBot | undefined => {
  const key = workspaceFlockKeys.bot(botId);
  const row = readSingleRow(flock, key)[serializeWorkspaceFlockKey(key)];
  return row && isBotRow(row) ? row.value : undefined;
};

export const writeWorkspaceBotToFlock = (
  flock: WorkspaceFlockWritableFlock,
  bot: WorkspaceBot
): boolean => writeWorkspaceFlockRow(flock, workspaceFlockKeys.bot(bot.id), bot);

type BotScopedValueMap = {
  botWorkItem: BotWorkItemDoc;
  botTrigger: BotTriggerDoc;
  botConnection: BotConnectionDoc;
  botRequest: BotCollabRequestDoc;
};
type BotScopedRowKind = keyof BotScopedValueMap;

const createBotScopedFlockAccessors = <K extends BotScopedRowKind>(kind: K) => {
  type Value = BotScopedValueMap[K];
  const isKindRow = (
    row: WorkspaceFlockRow
  ): row is Extract<WorkspaceFlockRow, { key: [K, BotId, string]; value: Value }> =>
    row.key[0] === kind;
  const makeKey = (botId: BotId, itemId: string): WorkspaceFlockKey =>
    workspaceFlockKeys[kind](botId, itemId);

  return {
    groupByBot: (rows: WorkspaceFlockRowMap): Record<string, Record<string, Value>> => {
      const byBot: Record<string, Record<string, Value>> = {};
      for (const row of Object.values(rows)) {
        if (!isKindRow(row)) continue;
        const botId = row.key[1];
        (byBot[botId] ??= {})[row.value.id] = row.value as Value;
      }
      return byBot;
    },
    readForBot: (flock: WorkspaceFlockReadableFlock, botId: BotId): Record<string, Value> => {
      const out: Record<string, Value> = {};
      for (const candidate of flock.scan({ prefix: [kind, botId] })) {
        const row = parseWorkspaceFlockRow(candidate.key, candidate.value);
        if (row && isKindRow(row) && row.key[1] === botId) {
          out[row.value.id] = row.value as Value;
        }
      }
      return out;
    },
    readOne: (
      flock: WorkspaceFlockReadableFlock,
      botId: BotId,
      itemId: string
    ): Value | undefined => {
      const key = makeKey(botId, itemId);
      const row = readSingleRow(flock, key)[serializeWorkspaceFlockKey(key)];
      return row && isKindRow(row) ? (row.value as Value) : undefined;
    },
    write: (flock: WorkspaceFlockWritableFlock, botId: BotId, value: Value): boolean =>
      writeWorkspaceFlockRow(flock, makeKey(botId, value.id), value),
    remove: (flock: WorkspaceFlockWritableFlock, botId: BotId, itemId: string): boolean =>
      deleteWorkspaceFlockRow(flock, makeKey(botId, itemId)),
  };
};

const botWorkItemAccessors = createBotScopedFlockAccessors('botWorkItem');
/** All Bot WorkItems grouped by `botId`. */
export const getAllWorkspaceBotWorkItems = botWorkItemAccessors.groupByBot;
/** Prefix-scans a single Bot's WorkItems directly from a readable Flock. */
export const readWorkspaceBotWorkItemsFromFlock = botWorkItemAccessors.readForBot;
export const writeWorkspaceBotWorkItemToFlock = botWorkItemAccessors.write;
export const deleteWorkspaceBotWorkItemFromFlock = botWorkItemAccessors.remove;

const botTriggerAccessors = createBotScopedFlockAccessors('botTrigger');
/** All Bot trigger projections grouped by `botId`. */
export const getAllWorkspaceBotTriggers = botTriggerAccessors.groupByBot;
/** Prefix-scans a single Bot's trigger projections directly from a readable Flock. */
export const readWorkspaceBotTriggersFromFlock = botTriggerAccessors.readForBot;
export const writeWorkspaceBotTriggerToFlock = botTriggerAccessors.write;
export const deleteWorkspaceBotTriggerFromFlock = botTriggerAccessors.remove;

const hasRawBoundIdentities = (
  flock: WorkspaceFlockReadableFlock,
  key: WorkspaceFlockBotConnectionKey
): boolean => {
  for (const candidate of flock.scan({ prefix: key })) {
    if (
      candidate.key.length !== key.length ||
      candidate.key[0] !== key[0] ||
      candidate.key[1] !== key[1] ||
      candidate.key[2] !== key[2]
    ) {
      continue;
    }
    const raw = candidate.value;
    if (
      raw &&
      typeof raw === 'object' &&
      Array.isArray((raw as { boundIdentities?: unknown }).boundIdentities) &&
      (raw as { boundIdentities: unknown[] }).boundIdentities.length > 0
    ) {
      return true;
    }
  }
  return false;
};

const botConnectionAccessors = createBotScopedFlockAccessors('botConnection');
/** All Bot connector connection projections grouped by owning `botId`. */
export const getAllWorkspaceBotConnections = botConnectionAccessors.groupByBot;
/** Prefix-scans a single Bot's connection projections directly from a readable Flock. */
export const readWorkspaceBotConnectionsFromFlock = botConnectionAccessors.readForBot;
/**
 * Writes a Bot connection projection to Workspace Flock, stripping raw
 * `boundIdentities` while preserving `boundIdentityCount` (and rewriting legacy
 * raw rows that still contain `boundIdentities`).
 */
export const writeWorkspaceBotConnectionToFlock = (
  flock: WorkspaceFlockWritableFlock,
  botId: BotId,
  value: BotConnectionDoc
): boolean => {
  const projected = toBotConnectionFlockProjection(value);
  const key = workspaceFlockKeys.botConnection(botId, projected.id);
  if (!hasRawBoundIdentities(flock, key)) {
    return botConnectionAccessors.write(flock, botId, projected);
  }
  const row = parseWorkspaceFlockRow(key, projected);
  if (!row) {
    return false;
  }
  flock.set(row.key, row.value);
  flock.commit();
  return true;
};
export const deleteWorkspaceBotConnectionFromFlock = botConnectionAccessors.remove;

const botRequestAccessors = createBotScopedFlockAccessors('botRequest');
/** All Bot collaboration requests grouped by target `botId`. */
export const getAllWorkspaceBotRequests = botRequestAccessors.groupByBot;

/** Prefix-scans every Bot's collaboration requests directly from a readable Flock. */
export const readAllWorkspaceBotRequestsFromFlock = (
  flock: WorkspaceFlockReadableFlock
): BotCollabRequestDoc[] => {
  const out: BotCollabRequestDoc[] = [];
  for (const candidate of flock.scan({ prefix: ['botRequest'] })) {
    const row = parseWorkspaceFlockRow(candidate.key, candidate.value);
    if (row && isBotRequestRow(row)) {
      out.push(row.value);
    }
  }
  return out;
};

/** Prefix-scans a single Bot's collaboration requests directly from a readable Flock. */
export const readWorkspaceBotRequestsFromFlock = botRequestAccessors.readForBot;
/** Reads a single collaboration request row (`['botRequest', botId, requestId]`) directly from a readable Flock. */
export const readWorkspaceBotRequestFromFlock = botRequestAccessors.readOne;
export const writeWorkspaceBotRequestToFlock = botRequestAccessors.write;
export const deleteWorkspaceBotRequestFromFlock = botRequestAccessors.remove;

export const listWorkspaceMemoryRepos = (rows: WorkspaceFlockRowMap): MemoryRepoDoc[] =>
  Object.values(rows)
    .filter(isMemoryRepoRow)
    .map((row) => row.value)
    .sort(
      (left, right) =>
        right.updatedAt - left.updatedAt ||
        left.name.localeCompare(right.name) ||
        left.id.localeCompare(right.id)
    );

export const readMemoryReposFromFlock = (flock: WorkspaceFlockReadableFlock): MemoryRepoDoc[] => {
  const out: MemoryRepoDoc[] = [];
  for (const candidate of flock.scan({ prefix: ['memoryRepo'] })) {
    const row = parseWorkspaceFlockRow(candidate.key, candidate.value);
    if (row && isMemoryRepoRow(row)) {
      out.push(row.value);
    }
  }
  return out.sort(
    (left, right) => left.createdAt - right.createdAt || left.name.localeCompare(right.name)
  );
};

export const readMemoryRepoFromFlock = (
  flock: WorkspaceFlockReadableFlock,
  memoryId: MemoryRepoId
): MemoryRepoDoc | undefined => {
  if (!isValidMemoryRepoId(memoryId)) return undefined;
  const key = workspaceFlockKeys.memoryRepo(memoryId);
  const row = readSingleRow(flock, key)[serializeWorkspaceFlockKey(key)];
  return row && isMemoryRepoRow(row) ? row.value : undefined;
};

export const writeMemoryRepoToFlock = (
  flock: WorkspaceFlockWritableFlock,
  repo: MemoryRepoDoc
): boolean => writeWorkspaceFlockRow(flock, workspaceFlockKeys.memoryRepo(repo.id), repo);

export const deleteMemoryRepoFromFlock = (
  flock: WorkspaceFlockWritableFlock,
  memoryId: MemoryRepoId
): boolean =>
  isValidMemoryRepoId(memoryId)
    ? deleteWorkspaceFlockRow(flock, workspaceFlockKeys.memoryRepo(memoryId))
    : false;
