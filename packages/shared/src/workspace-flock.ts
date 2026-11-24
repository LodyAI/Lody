import {
  syncChallengeSchema,
  type PluginSyncChallenge,
  workspacePluginEntrySchema,
  type WorkspacePluginEntry,
} from './plugins/workspace-entry';
import {
  normalizeWorkspaceProject,
  type WorkspaceProject,
  type ProjectId,
} from './workspace-project';
import { normalizeAgentRole, serializeAgentRoleRow, type AgentRole } from './agent-role';
import type { AgentRoleId, McpServerId, WorkspaceId } from './ids';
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
type ChallengeKey = ['pluginSyncChallenge', string, string, string];
type ChallengeRow = { key: ChallengeKey; value: PluginSyncChallenge };
type OwnerSyncKey = ['pluginOwnerSync', string, string];
type OwnerSyncRow = { key: OwnerSyncKey; value: WorkspacePluginEntry };
type PluginKey = ['plugin', string];
type PluginRow = { key: PluginKey; value: WorkspacePluginEntry };
export type WorkspaceFlockKey =
  | ChallengeKey
  | OwnerSyncKey
  | PluginKey
  | WorkspaceFlockPinSectionKey
  | WorkspaceFlockProjectKey
  | WorkspaceFlockMcpServerKey
  | WorkspaceFlockAgentRoleKey
  | WorkspaceFlockProjectMcpDefaultKey
  | WorkspaceFlockGitIdentityKey;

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
  'pluginSyncChallenge',
  'pluginOwnerSync',
  'plugin',
  'mcpServer',
  'agentRole',
  'project',
  'projectMcpDefault',
  'pinSection',
  'gitId',
] as const;

export const workspaceFlockKeys = {
  pluginSyncChallenge: (owner: string, machine: string, id: string): ChallengeKey => [
    'pluginSyncChallenge',
    owner,
    machine,
    id,
  ],
  pluginOwnerSync: (owner: string, id: string): OwnerSyncKey => ['pluginOwnerSync', owner, id],
  plugin: (id: string): PluginKey => ['plugin', id],
  project: (id: ProjectId): WorkspaceFlockProjectKey => ['project', id],
  projectMcpDefault: (projectKey: string): WorkspaceFlockProjectMcpDefaultKey => [
    'projectMcpDefault',
    projectKey,
  ],
  mcpServer: (id: McpServerId): WorkspaceFlockMcpServerKey => ['mcpServer', id],
  agentRole: (id: AgentRoleId): WorkspaceFlockAgentRoleKey => ['agentRole', id],
  pinSection: (id: string): WorkspaceFlockPinSectionKey => ['pinSection', id],
  gitId: (userId: string): WorkspaceFlockGitIdentityKey => ['gitId', userId],
} as const;

export type ParsedWorkspaceFlockKey =
  | { kind: 'pluginSyncChallenge'; key: ChallengeKey }
  | { kind: 'pluginOwnerSync'; key: OwnerSyncKey }
  | { kind: 'plugin'; key: PluginKey }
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
    };

export const parseWorkspaceFlockKey = (
  key: readonly unknown[]
): ParsedWorkspaceFlockKey | undefined => {
  if (
    key.length === 4 &&
    key[0] === 'pluginSyncChallenge' &&
    typeof key[1] === 'string' &&
    typeof key[2] === 'string' &&
    typeof key[3] === 'string'
  )
    return {
      kind: 'pluginSyncChallenge',
      key: workspaceFlockKeys.pluginSyncChallenge(key[1], key[2], key[3]),
    };
  if (
    key.length === 3 &&
    key[0] === 'pluginOwnerSync' &&
    typeof key[1] === 'string' &&
    typeof key[2] === 'string'
  )
    return { kind: 'pluginOwnerSync', key: workspaceFlockKeys.pluginOwnerSync(key[1], key[2]) };
  if (key.length !== 2 || typeof key[1] !== 'string') {
    return undefined;
  }
  const id = key[1].trim();
  if (!id) {
    return undefined;
  }
  if (key[0] === 'plugin') return { kind: 'plugin', key: workspaceFlockKeys.plugin(id) };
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
export type WorkspaceFlockRow =
  | ChallengeRow
  | OwnerSyncRow
  | PluginRow
  | WorkspaceFlockPinSectionRow
  | WorkspaceFlockProjectRow
  | WorkspaceFlockMcpServerRow
  | WorkspaceFlockAgentRoleRow
  | WorkspaceFlockProjectMcpDefaultRow
  | WorkspaceFlockGitIdentityRow;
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
  if (parsedKey.kind === 'pluginSyncChallenge') {
    const r = syncChallengeSchema.safeParse(value);
    return r.success &&
      r.data.owner === key[1] &&
      r.data.machine === key[2] &&
      r.data.plugin === key[3]
      ? { key: parsedKey.key, value: r.data }
      : undefined;
  }
  if (parsedKey.kind === 'pluginOwnerSync') {
    const r = workspacePluginEntrySchema.safeParse(value);
    return r.success &&
      r.data.sync_owner_user_id === parsedKey.key[1] &&
      r.data.plugin_id === parsedKey.key[2] &&
      !r.data.sync_challenge &&
      !!r.data.sync_decision_id &&
      r.data.sync_signature
      ? { key: parsedKey.key, value: r.data }
      : undefined;
  }
  if (parsedKey.kind === 'plugin') {
    const r = workspacePluginEntrySchema.safeParse(value);
    return r.success && r.data.plugin_id === parsedKey.key[1]
      ? { key: parsedKey.key, value: r.data }
      : undefined;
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
export const listWorkspacePlugins = (rows: WorkspaceFlockRowMap) =>
  Object.values(rows)
    .filter((r): r is PluginRow => r.key[0] === 'plugin')
    .map((r) => r.value);
export const writeWorkspacePluginToFlock = (
  flock: WorkspaceFlockWritableFlock,
  entry: WorkspacePluginEntry
) => writeWorkspaceFlockRow(flock, workspaceFlockKeys.plugin(entry.plugin_id), entry);

export const listPluginOwnerPins = (rows: WorkspaceFlockRowMap) =>
  Object.values(rows)
    .filter((row): row is OwnerSyncRow => row.key[0] === 'pluginOwnerSync')
    .map((row) => row.value);

export const listPluginChallenges = (rows: WorkspaceFlockRowMap) =>
  Object.values(rows)
    .filter((row): row is ChallengeRow => row.key[0] === 'pluginSyncChallenge')
    .map((row) => row.value);
