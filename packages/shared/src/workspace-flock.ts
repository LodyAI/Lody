import {
  normalizeWorkspaceProject,
  type WorkspaceProject,
  type ProjectId,
} from './workspace-project';
import { normalizeAgentRole, serializeAgentRoleRow, type AgentRole } from './agent-role';
import type { AgentRoleId, BotId, McpServerId, WorkspaceId } from './ids';
import {
  normalizeWorkspaceBot,
  serializeWorkspaceBotRow,
  type WorkspaceBot,
} from './workspace-bot';
import {
  normalizeBotWorkItemDoc,
  normalizeWorkItemId,
  type BotWorkItemDoc,
} from './bot-work-items';
import { normalizeBotTriggerDoc, type BotTriggerDoc } from './bot-triggers';
import { normalizeBotConnectionDoc, type BotConnectionDoc } from './bot-connectors';
import {
  normalizeBotCollabRequestDoc,
  normalizeBotCollabRequestId,
  type BotCollabRequestDoc,
} from './bot-requests';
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
  | WorkspaceFlockBotRequestKey;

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
  | WorkspaceFlockBotRequestRow;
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

const isBotWorkItemRow = (row: WorkspaceFlockRow): row is WorkspaceFlockBotWorkItemRow =>
  row.key[0] === 'botWorkItem';

const isBotTriggerRow = (row: WorkspaceFlockRow): row is WorkspaceFlockBotTriggerRow =>
  row.key[0] === 'botTrigger';

const isBotConnectionRow = (row: WorkspaceFlockRow): row is WorkspaceFlockBotConnectionRow =>
  row.key[0] === 'botConnection';

const isBotRequestRow = (row: WorkspaceFlockRow): row is WorkspaceFlockBotRequestRow =>
  row.key[0] === 'botRequest';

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
        : isBotRow(row)
          ? serializeWorkspaceBotRow(row.value)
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

export const getWorkspaceBot = (
  rows: WorkspaceFlockRowMap,
  botId: BotId
): WorkspaceBot | undefined => {
  const row = rows[serializeWorkspaceFlockKey(workspaceFlockKeys.bot(botId))];
  return row && isBotRow(row) ? row.value : undefined;
};

export const readWorkspaceBotFromFlock = (
  flock: WorkspaceFlockReadableFlock,
  botId: BotId
): WorkspaceBot | undefined => {
  const key = workspaceFlockKeys.bot(botId);
  return getWorkspaceBot(readSingleRow(flock, key), botId);
};

export const writeWorkspaceBotToFlock = (
  flock: WorkspaceFlockWritableFlock,
  bot: WorkspaceBot
): boolean => writeWorkspaceFlockRow(flock, workspaceFlockKeys.bot(bot.id), bot);

export const deleteWorkspaceBotFromFlock = (
  flock: WorkspaceFlockWritableFlock,
  botId: BotId
): boolean => deleteWorkspaceFlockRow(flock, workspaceFlockKeys.bot(botId));

/** All Bot WorkItems grouped by `botId`. */
export const getAllWorkspaceBotWorkItems = (
  rows: WorkspaceFlockRowMap
): Record<string, Record<string, BotWorkItemDoc>> => {
  const byBot: Record<string, Record<string, BotWorkItemDoc>> = {};
  for (const row of Object.values(rows)) {
    if (!isBotWorkItemRow(row)) continue;
    const botId = row.key[1];
    (byBot[botId] ??= {})[row.value.id] = row.value;
  }
  return byBot;
};

/** WorkItems owned by a specific `botId`. */
export const getWorkspaceBotWorkItems = (
  rows: WorkspaceFlockRowMap,
  botId: BotId
): Record<string, BotWorkItemDoc> => {
  const out: Record<string, BotWorkItemDoc> = {};
  for (const row of Object.values(rows)) {
    if (isBotWorkItemRow(row) && row.key[1] === botId) {
      out[row.value.id] = row.value;
    }
  }
  return out;
};

/** Prefix-scans a single Bot's WorkItems directly from a readable Flock. */
export const readWorkspaceBotWorkItemsFromFlock = (
  flock: WorkspaceFlockReadableFlock,
  botId: BotId
): Record<string, BotWorkItemDoc> => {
  const out: Record<string, BotWorkItemDoc> = {};
  for (const candidate of flock.scan({ prefix: ['botWorkItem', botId] })) {
    const row = parseWorkspaceFlockRow(candidate.key, candidate.value);
    if (row && isBotWorkItemRow(row) && row.key[1] === botId) {
      out[row.value.id] = row.value;
    }
  }
  return out;
};

export const writeWorkspaceBotWorkItemToFlock = (
  flock: WorkspaceFlockWritableFlock,
  botId: BotId,
  workItem: BotWorkItemDoc
): boolean =>
  writeWorkspaceFlockRow(flock, workspaceFlockKeys.botWorkItem(botId, workItem.id), workItem);

export const deleteWorkspaceBotWorkItemFromFlock = (
  flock: WorkspaceFlockWritableFlock,
  botId: BotId,
  workItemId: string
): boolean => deleteWorkspaceFlockRow(flock, workspaceFlockKeys.botWorkItem(botId, workItemId));

/** All Bot trigger projections grouped by `botId`. */
export const getAllWorkspaceBotTriggers = (
  rows: WorkspaceFlockRowMap
): Record<string, Record<string, BotTriggerDoc>> => {
  const byBot: Record<string, Record<string, BotTriggerDoc>> = {};
  for (const row of Object.values(rows)) {
    if (!isBotTriggerRow(row)) continue;
    const botId = row.key[1];
    (byBot[botId] ??= {})[row.value.id] = row.value;
  }
  return byBot;
};

/** Trigger projections owned by a specific `botId`. */
export const getWorkspaceBotTriggers = (
  rows: WorkspaceFlockRowMap,
  botId: BotId
): Record<string, BotTriggerDoc> => {
  const out: Record<string, BotTriggerDoc> = {};
  for (const row of Object.values(rows)) {
    if (isBotTriggerRow(row) && row.key[1] === botId) {
      out[row.value.id] = row.value;
    }
  }
  return out;
};

/** Prefix-scans a single Bot's trigger projections directly from a readable Flock. */
export const readWorkspaceBotTriggersFromFlock = (
  flock: WorkspaceFlockReadableFlock,
  botId: BotId
): Record<string, BotTriggerDoc> => {
  const out: Record<string, BotTriggerDoc> = {};
  for (const candidate of flock.scan({ prefix: ['botTrigger', botId] })) {
    const row = parseWorkspaceFlockRow(candidate.key, candidate.value);
    if (row && isBotTriggerRow(row) && row.key[1] === botId) {
      out[row.value.id] = row.value;
    }
  }
  return out;
};

export const writeWorkspaceBotTriggerToFlock = (
  flock: WorkspaceFlockWritableFlock,
  botId: BotId,
  trigger: BotTriggerDoc
): boolean =>
  writeWorkspaceFlockRow(flock, workspaceFlockKeys.botTrigger(botId, trigger.id), trigger);

export const deleteWorkspaceBotTriggerFromFlock = (
  flock: WorkspaceFlockWritableFlock,
  botId: BotId,
  triggerId: string
): boolean => deleteWorkspaceFlockRow(flock, workspaceFlockKeys.botTrigger(botId, triggerId));

/** All Bot connector connection projections grouped by owning `botId`. */
export const getAllWorkspaceBotConnections = (
  rows: WorkspaceFlockRowMap
): Record<string, Record<string, BotConnectionDoc>> => {
  const byBot: Record<string, Record<string, BotConnectionDoc>> = {};
  for (const row of Object.values(rows)) {
    if (!isBotConnectionRow(row)) continue;
    const botId = row.key[1];
    (byBot[botId] ??= {})[row.value.id] = row.value;
  }
  return byBot;
};

/** Connector connection projections owned by a specific `botId`. */
export const getWorkspaceBotConnections = (
  rows: WorkspaceFlockRowMap,
  botId: BotId
): Record<string, BotConnectionDoc> => {
  const out: Record<string, BotConnectionDoc> = {};
  for (const row of Object.values(rows)) {
    if (isBotConnectionRow(row) && row.key[1] === botId) {
      out[row.value.id] = row.value;
    }
  }
  return out;
};

/** Prefix-scans a single Bot's connection projections directly from a readable Flock. */
export const readWorkspaceBotConnectionsFromFlock = (
  flock: WorkspaceFlockReadableFlock,
  botId: BotId
): Record<string, BotConnectionDoc> => {
  const out: Record<string, BotConnectionDoc> = {};
  for (const candidate of flock.scan({ prefix: ['botConnection', botId] })) {
    const row = parseWorkspaceFlockRow(candidate.key, candidate.value);
    if (row && isBotConnectionRow(row) && row.key[1] === botId) {
      out[row.value.id] = row.value;
    }
  }
  return out;
};

export const writeWorkspaceBotConnectionToFlock = (
  flock: WorkspaceFlockWritableFlock,
  botId: BotId,
  connection: BotConnectionDoc
): boolean =>
  writeWorkspaceFlockRow(flock, workspaceFlockKeys.botConnection(botId, connection.id), connection);

export const deleteWorkspaceBotConnectionFromFlock = (
  flock: WorkspaceFlockWritableFlock,
  botId: BotId,
  connectionId: string
): boolean => deleteWorkspaceFlockRow(flock, workspaceFlockKeys.botConnection(botId, connectionId));

/** All Bot collaboration requests grouped by target `botId`. */
export const getAllWorkspaceBotRequests = (
  rows: WorkspaceFlockRowMap
): Record<string, Record<string, BotCollabRequestDoc>> => {
  const byBot: Record<string, Record<string, BotCollabRequestDoc>> = {};
  for (const row of Object.values(rows)) {
    if (!isBotRequestRow(row)) continue;
    const botId = row.key[1];
    (byBot[botId] ??= {})[row.value.id] = row.value;
  }
  return byBot;
};

/** Collaboration requests targeting a specific `botId`. */
export const getWorkspaceBotRequests = (
  rows: WorkspaceFlockRowMap,
  botId: BotId
): Record<string, BotCollabRequestDoc> => {
  const out: Record<string, BotCollabRequestDoc> = {};
  for (const row of Object.values(rows)) {
    if (isBotRequestRow(row) && row.key[1] === botId) {
      out[row.value.id] = row.value;
    }
  }
  return out;
};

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
export const readWorkspaceBotRequestsFromFlock = (
  flock: WorkspaceFlockReadableFlock,
  botId: BotId
): Record<string, BotCollabRequestDoc> => {
  const out: Record<string, BotCollabRequestDoc> = {};
  for (const candidate of flock.scan({ prefix: ['botRequest', botId] })) {
    const row = parseWorkspaceFlockRow(candidate.key, candidate.value);
    if (row && isBotRequestRow(row) && row.key[1] === botId) {
      out[row.value.id] = row.value;
    }
  }
  return out;
};

export const writeWorkspaceBotRequestToFlock = (
  flock: WorkspaceFlockWritableFlock,
  botId: BotId,
  request: BotCollabRequestDoc
): boolean =>
  writeWorkspaceFlockRow(flock, workspaceFlockKeys.botRequest(botId, request.id), request);

export const deleteWorkspaceBotRequestFromFlock = (
  flock: WorkspaceFlockWritableFlock,
  botId: BotId,
  requestId: string
): boolean => deleteWorkspaceFlockRow(flock, workspaceFlockKeys.botRequest(botId, requestId));
