import {
  BOT_AVATAR_ROW_VERSION,
  botAvatarsFlockKeys,
  botChatsFlockKeys,
  botRequestsFlockKeys,
  botStateFlockKeys,
  getBotAvatarsFlockDocId,
  getBotChatsFlockDocId,
  getBotRequestsFlockDocId,
  getBotStateFlockDocId,
  getMachineFlockDocId,
  getProjectMcpKey,
  getWorkspaceFlockDocId,
  machineFlockKeys,
  normalizeBotAvatarRow,
  normalizeBotChatDoc,
  normalizeMcpDefaultSelection,
  normalizeMemberGitIdentityPreference,
  normalizeBotCollabRequestDoc,
  normalizeBotTicketDoc,
  normalizeBotWorkItemDoc,
  normalizePinSection,
  readBotChildWatchesFromBotFlock,
  readBotPromisesFromBotFlock,
  readBotWatchedPrsFromBotFlock,
  serializeAgentRoleRow,
  serializeMemberGitIdentityRow,
  serializeWorkspaceBotRow,
  assertPublicMcpServer,
  workspaceFlockKeys,
  type AgentRole,
  type AgentRoleId,
  type BotCollabRequestDoc,
  type BotChatDoc,
  type BotId,
  type BotTicketDoc,
  type BotWorkItemDoc,
  type MachineId,
  type McpServerId,
  type MemberGitIdentityPreference,
  type PinSection,
  type ProjectId,
  type ProjectRef,
  type SessionId,
  type WorkspaceBot,
  type WorkspaceId,
  type WorkspaceMcpServerMeta,
  type WorkspaceProject,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { resolveMachineAccess, type WorkspaceSecurityContext } from './machine-access';

/**
 * Catalog mutations: durable locally, shared optimistically.
 *
 * Every write resolves as soon as `flockRowPut`/`flockRowDelete` lands — that is
 * the point at which the row exists and the UI can move on. The explicit upload
 * still runs, but nobody waits for it and no surface reports it:
 *
 * - it is a round trip, and blocking an editor on it made a finished, already
 *   durable save sit there looking unfinished for seconds;
 * - failing it is not a failed save, and the old "saved on this device but not
 *   yet synced" banner said something the user could neither act on nor dismiss;
 * - the catalog room stays joined while any consumer is mounted, so a document
 *   this one-shot upload could not push reconciles on the room's own sync.
 *
 * What must never happen is the opposite: reporting a write as failed, or
 * rolling one back, because the upload did not go through.
 */

export type WorkspaceCatalogWriteDeps = {
  workspaceId: WorkspaceId;
  writer: Pick<WorkspaceRuntime['writer'], 'flockRowPut' | 'flockRowDelete'>;
  repo: Pick<WorkspaceRuntime['repo'], 'openFlockDoc'>;
};

const uploadFlockDoc = async (
  deps: WorkspaceCatalogWriteDeps,
  docId: string,
  label: string
): Promise<void> => {
  try {
    const handle = await deps.repo.openFlockDoc(docId);
    await handle.syncOnce();
  } catch (error) {
    console.warn(`${label} upload deferred to room sync`, error);
  }
};

/**
 * Push the committed document to the workspace, best effort.
 *
 * Never rejects: a caller has already made its change durable, and there is
 * nothing for it — or the user — to do about a failed upload but let the room
 * carry it later.
 */
export const uploadWorkspaceCatalog = (deps: WorkspaceCatalogWriteDeps): Promise<void> =>
  uploadFlockDoc(deps, getWorkspaceFlockDocId(deps.workspaceId), 'Workspace catalog');

/** Durable write, then an upload nobody waits on. */
const putFlockRow = async (
  deps: WorkspaceCatalogWriteDeps,
  docId: string,
  key: Parameters<WorkspaceRuntime['writer']['flockRowPut']>[1],
  value: unknown,
  label: string
): Promise<void> => {
  await deps.writer.flockRowPut(docId, key, value);
  void uploadFlockDoc(deps, docId, label);
};

const putRow = (
  deps: WorkspaceCatalogWriteDeps,
  key: Parameters<WorkspaceRuntime['writer']['flockRowPut']>[1],
  value: unknown
): Promise<void> =>
  putFlockRow(deps, getWorkspaceFlockDocId(deps.workspaceId), key, value, 'Workspace catalog');

const deleteRow = async (
  deps: WorkspaceCatalogWriteDeps,
  key: Parameters<WorkspaceRuntime['writer']['flockRowDelete']>[1]
): Promise<void> => {
  await deps.writer.flockRowDelete(getWorkspaceFlockDocId(deps.workspaceId), key);
  void uploadWorkspaceCatalog(deps);
};

export const putWorkspaceMcpServer = (
  deps: WorkspaceCatalogWriteDeps,
  entry: WorkspaceMcpServerMeta
): Promise<void> => {
  assertPublicMcpServer(entry);
  return putRow(deps, workspaceFlockKeys.mcpServer(entry.id), entry);
};

export const deleteWorkspaceMcpServer = (
  deps: WorkspaceCatalogWriteDeps,
  id: McpServerId
): Promise<void> => deleteRow(deps, workspaceFlockKeys.mcpServer(id));

/**
 * Write a Role — created, edited, shared, or unshared.
 *
 * Sharing is this same call: `visibility` lives on the row, so the whole catalog
 * stays one family and no state exists where a Role is in both directories or
 * neither. The stored shape is the serializer's: v1 for a single-target Role,
 * v2 — which older clients skip rather than rewrite — once it has several.
 */
export const writeWorkspaceAgentRole = (
  deps: WorkspaceCatalogWriteDeps,
  role: AgentRole
): Promise<void> =>
  putRow(deps, workspaceFlockKeys.agentRole(role.id), serializeAgentRoleRow(role));

export const deleteWorkspaceAgentRole = (
  deps: WorkspaceCatalogWriteDeps,
  id: AgentRoleId
): Promise<void> => deleteRow(deps, workspaceFlockKeys.agentRole(id));

/** Write a first-class Bot entity — created, edited, reset (`activeSessionId`), or archived. */
export const writeWorkspaceBot = (
  deps: WorkspaceCatalogWriteDeps,
  bot: WorkspaceBot
): Promise<void> => putRow(deps, workspaceFlockKeys.bot(bot.id), serializeWorkspaceBotRow(bot));

/** Write a Bot-owned WorkItem row (`['workItem', workItemId]`) in its lazy per-Bot state Flock. */
export const writeWorkspaceBotWorkItem = (
  deps: WorkspaceCatalogWriteDeps,
  botId: BotId,
  workItem: BotWorkItemDoc
): Promise<void> => {
  const normalized = normalizeBotWorkItemDoc(workItem, workItem.id);
  if (!normalized) throw new Error('Invalid Bot WorkItem');
  return putFlockRow(
    deps,
    getBotStateFlockDocId(deps.workspaceId, botId),
    botStateFlockKeys.workItem(normalized.id),
    normalized,
    'Bot state flock'
  );
};

/** Write a Bot-owned task-board ticket (`['ticket', ticketId]`) in its lazy per-Bot state Flock. */
export const writeWorkspaceBotTicket = (
  deps: WorkspaceCatalogWriteDeps,
  botId: BotId,
  ticket: BotTicketDoc
): Promise<void> => {
  const normalized = normalizeBotTicketDoc(ticket, ticket.id);
  if (!normalized) throw new Error('Invalid Bot Ticket');
  return putFlockRow(
    deps,
    getBotStateFlockDocId(deps.workspaceId, botId),
    botStateFlockKeys.ticket(normalized.id),
    normalized,
    'Bot state flock'
  );
};

/**
 * Rebinds open workflow pointers (pending promises, armed child watches, and
 * open watched PRs) in a Bot's state Flock from `previousSessionId` to
 * `nextSessionId` after Bot conversation reset or machine switch.
 */
export const rebindWorkspaceBotWorkflows = async (
  deps: WorkspaceCatalogWriteDeps,
  botId: BotId,
  previousSessionId: SessionId,
  nextSessionId: SessionId,
  now: number
): Promise<void> => {
  if (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId) return;
  const docId = getBotStateFlockDocId(deps.workspaceId, botId);
  const handle = await deps.repo.openFlockDoc(docId);
  let dirty = false;

  for (const promise of Object.values(readBotPromisesFromBotFlock(handle.flock))) {
    if (promise.status !== 'pending' || promise.sourceSessionId !== previousSessionId) continue;
    await deps.writer.flockRowPut(docId, botStateFlockKeys.promise(promise.id), {
      ...promise,
      sourceSessionId: nextSessionId,
      updatedAt: Math.max(promise.updatedAt, now),
    });
    dirty = true;
  }

  for (const watch of Object.values(readBotChildWatchesFromBotFlock(handle.flock))) {
    if (watch.status !== 'armed' || watch.parentSessionId !== previousSessionId) continue;
    await deps.writer.flockRowPut(docId, botStateFlockKeys.childWatch(watch.childSessionId), {
      ...watch,
      parentSessionId: nextSessionId,
      updatedAt: Math.max(watch.updatedAt, now),
    });
    dirty = true;
  }

  for (const pr of Object.values(readBotWatchedPrsFromBotFlock(handle.flock))) {
    if (
      pr.status === 'merged' ||
      pr.status === 'closed' ||
      pr.sourceSessionId !== previousSessionId
    ) {
      continue;
    }
    await deps.writer.flockRowPut(docId, botStateFlockKeys.watchedPr(pr.key), {
      ...pr,
      sourceSessionId: nextSessionId,
      updatedAt: Math.max(pr.updatedAt, now),
    });
    dirty = true;
  }

  if (dirty) {
    void uploadFlockDoc(deps, docId, 'Bot state flock');
  }
};

/** Write a Bot group chat / channel record (`['chat', chatId]`) in lazy `{workspaceId}:bc`. */
export const writeWorkspaceBotChat = (
  deps: WorkspaceCatalogWriteDeps,
  chat: BotChatDoc
): Promise<void> => {
  const normalized = normalizeBotChatDoc(chat, chat.chatId);
  if (!normalized) throw new Error('Invalid Bot Chat');
  return putFlockRow(
    deps,
    getBotChatsFlockDocId(deps.workspaceId),
    botChatsFlockKeys.chat(normalized.chatId),
    normalized,
    'Bot chats flock'
  );
};

/** Delete a Bot group chat / channel record (`['chat', chatId]`) from lazy `{workspaceId}:bc`. */
export const deleteWorkspaceBotChat = async (
  deps: WorkspaceCatalogWriteDeps,
  chatId: string
): Promise<void> => {
  const docId = getBotChatsFlockDocId(deps.workspaceId);
  await deps.writer.flockRowDelete(docId, botChatsFlockKeys.chat(chatId));
  void uploadFlockDoc(deps, docId, 'Bot chats flock');
};

/** Write a cross-member Bot collaboration request (`['request', toBotId, requestId]`) in `{workspaceId}:br`. */
export const writeWorkspaceBotCollabRequest = (
  deps: WorkspaceCatalogWriteDeps,
  request: BotCollabRequestDoc
): Promise<void> => {
  const normalized = normalizeBotCollabRequestDoc(request, request.id);
  if (!normalized) throw new Error('Invalid Bot collaboration request');
  return putFlockRow(
    deps,
    getBotRequestsFlockDocId(deps.workspaceId),
    botRequestsFlockKeys.request(normalized.toBotId, normalized.id),
    normalized,
    'Bot requests flock'
  );
};

/** Write a custom Bot avatar blob (`['avatar', botId]`) in lazy `{workspaceId}:ba` and return its new `avatarRev`. */
export const writeWorkspaceBotAvatar = async (
  deps: WorkspaceCatalogWriteDeps,
  botId: BotId,
  dataUrl: string
): Promise<string> => {
  const rev =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const normalized = normalizeBotAvatarRow({
    v: BOT_AVATAR_ROW_VERSION,
    rev,
    dataUrl,
    updatedAt: Date.now(),
  });
  if (!normalized) throw new Error('Invalid Bot avatar image');
  await putFlockRow(
    deps,
    getBotAvatarsFlockDocId(deps.workspaceId),
    botAvatarsFlockKeys.avatar(botId),
    normalized,
    'Bot avatars flock'
  );
  return normalized.rev;
};

/** Delete a Bot's custom avatar blob (`['avatar', botId]`) from `{workspaceId}:ba`. */
export const deleteWorkspaceBotAvatar = async (
  deps: WorkspaceCatalogWriteDeps,
  botId: BotId
): Promise<void> => {
  const docId = getBotAvatarsFlockDocId(deps.workspaceId);
  await deps.writer.flockRowDelete(docId, botAvatarsFlockKeys.avatar(botId));
  void uploadFlockDoc(deps, docId, 'Bot avatars flock');
};

/** Write a Project group — created or edited. Each content change bumps `revision`. */
export const writeWorkspaceProject = (
  deps: WorkspaceCatalogWriteDeps,
  project: WorkspaceProject
): Promise<void> => putRow(deps, workspaceFlockKeys.project(project.id), project);

export const deleteWorkspaceProject = (
  deps: WorkspaceCatalogWriteDeps,
  id: ProjectId
): Promise<void> => deleteRow(deps, workspaceFlockKeys.project(id));
/**
 * Create, rename or reorder a pin section: the whole row is one write.
 * A row the shared catalog would drop (blank name, bad key) is refused here.
 */
export const writeWorkspacePinSection = (
  deps: WorkspaceCatalogWriteDeps,
  section: PinSection
): Promise<void> => {
  const normalized = normalizePinSection(section);
  if (!normalized) return Promise.reject(new Error('Invalid pin section'));
  return putRow(deps, workspaceFlockKeys.pinSection(normalized.id), normalized);
};

/** Delete a section; its conversations fall back to the default section on read. */
export const deleteWorkspacePinSection = (
  deps: WorkspaceCatalogWriteDeps,
  id: string
): Promise<void> => deleteRow(deps, workspaceFlockKeys.pinSection(id));

export const writeWorkspaceMemberGitIdentity = (
  deps: WorkspaceCatalogWriteDeps,
  userId: string,
  preference: MemberGitIdentityPreference
): Promise<void> => {
  const normalizedUserId = userId.trim();
  const normalized = normalizeMemberGitIdentityPreference(preference);
  if (!normalizedUserId || !normalized) {
    return Promise.reject(new Error('Invalid Git commit identity preference'));
  }
  return putRow(
    deps,
    workspaceFlockKeys.gitId(normalizedUserId),
    serializeMemberGitIdentityRow(normalized)
  );
};

export const deleteWorkspaceMemberGitIdentity = (
  deps: WorkspaceCatalogWriteDeps,
  userId: string
): Promise<void> => {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return Promise.resolve();
  return deleteRow(deps, workspaceFlockKeys.gitId(normalizedUserId));
};

/**
 * Who may manage a project's defaults, resolved from live state by the caller
 * at the moment of the write — never from whether a switch was enabled.
 *
 * A local project belongs to its machine's owner (the same rule that owns
 * adding and removing it); a GitHub project to any member of the workspace the
 * repository is connected to.
 */
export type ProjectMcpDefaultAccess =
  | {
      kind: 'local';
      currentUserId: string | null;
      machineOwnerUserId: string | null;
      workspaceMode: WorkspaceSecurityContext['mode'];
    }
  | { kind: 'github'; currentUserId: string | null; repoInWorkspace: boolean };

/** The project a default belongs to; `machineId` identifies a local project only. */
export type ProjectMcpDefaultTarget = {
  workspaceId: WorkspaceId;
  project: ProjectRef;
  machineId?: string | null;
};

export type ProjectMcpDefaultManagement =
  | { kind: 'manage'; projectKey: string }
  | { kind: 'read_only'; reason: 'signed_out' | 'not_owner' | 'not_in_workspace' | 'no_project' };

export type McpDefaultWriteErrorCode = 'forbidden' | 'workspace_mismatch' | 'invalid_selection';

export class McpDefaultWriteError extends Error {
  constructor(
    readonly code: McpDefaultWriteErrorCode,
    scope: 'Project' | 'Machine'
  ) {
    super(`${scope} default MCP write rejected: ${code}`);
    this.name = 'McpDefaultWriteError';
  }
}

export const ProjectMcpDefaultWriteError = McpDefaultWriteError;

export type MachineMcpDefaultAccess = {
  currentUserId: string | null;
  machineOwnerUserId: string | null;
  workspaceMode: WorkspaceSecurityContext['mode'];
  isLocalMachine?: boolean;
};

export type MachineMcpDefaultTarget = {
  workspaceId: WorkspaceId;
  machineId: MachineId;
};

export type MachineMcpDefaultManagement =
  | { kind: 'manage'; machineId: MachineId }
  | { kind: 'read_only'; reason: 'signed_out' | 'not_owner' | 'no_machine' };

const MACHINE_ACCESS_PLACEHOLDER_ID = '__mcp_machine__' as MachineId;

const mcpSecurityContext = (
  workspaceMode: WorkspaceSecurityContext['mode'],
  workspaceId: WorkspaceId | string | null | undefined
): WorkspaceSecurityContext => {
  const trimmed = workspaceId?.trim();
  if (workspaceMode === 'plaintext' && trimmed) {
    return { mode: 'plaintext', workspaceId: trimmed as WorkspaceId };
  }
  if (workspaceMode === 'e2ee') {
    return { mode: 'e2ee' };
  }
  return { mode: 'unverified' };
};

const resolveMachineOwnerAccess = (
  target: {
    workspaceId: WorkspaceId | string | null | undefined;
    machineId?: string | null;
  },
  access: MachineMcpDefaultAccess
): { kind: 'manage' } | { kind: 'read_only'; reason: 'signed_out' | 'not_owner' } => {
  const machineId = (target.machineId?.trim() || MACHINE_ACCESS_PLACEHOLDER_ID) as MachineId;
  const resolved = resolveMachineAccess({
    machineId,
    machineOwnerUserId: access.machineOwnerUserId,
    currentUserId: access.currentUserId,
    localMachineId: access.isLocalMachine ? machineId : null,
    security: mcpSecurityContext(access.workspaceMode, target.workspaceId),
    shareEvidence: { kind: 'meta_only' },
  });
  if (resolved.canManageResources) {
    return { kind: 'manage' };
  }
  return access.currentUserId
    ? { kind: 'read_only', reason: 'not_owner' }
    : { kind: 'read_only', reason: 'signed_out' };
};

export const resolveProjectMcpDefaultManagement = (
  target: Pick<ProjectMcpDefaultTarget, 'workspaceId' | 'project' | 'machineId'>,
  access: ProjectMcpDefaultAccess
): ProjectMcpDefaultManagement => {
  const projectKey = getProjectMcpKey(target.project, target.machineId);
  if (!projectKey || access.kind !== target.project.kind) {
    return { kind: 'read_only', reason: 'no_project' };
  }
  if (access.kind === 'local') {
    const owned = resolveMachineOwnerAccess(target, access);
    return owned.kind === 'manage' ? { kind: 'manage', projectKey } : owned;
  }
  if (!access.currentUserId) return { kind: 'read_only', reason: 'signed_out' };
  return access.repoInWorkspace
    ? { kind: 'manage', projectKey }
    : { kind: 'read_only', reason: 'not_in_workspace' };
};

export const resolveMachineMcpDefaultManagement = (
  target: {
    workspaceId: WorkspaceId | string | null | undefined;
    machineId: MachineId | string | null | undefined;
  },
  access: MachineMcpDefaultAccess
): MachineMcpDefaultManagement => {
  const trimmed = target.machineId?.trim();
  if (!trimmed) return { kind: 'read_only', reason: 'no_machine' };
  const owned = resolveMachineOwnerAccess(
    { workspaceId: target.workspaceId, machineId: trimmed },
    access
  );
  return owned.kind === 'manage' ? { kind: 'manage', machineId: trimmed as MachineId } : owned;
};

/**
 * Replace a project's whole default selection; `[]` turns every server off.
 *
 * Authority, workspace scope and the selection are checked here, at the write,
 * so a stale or forged call cannot land a row a disabled switch would have
 * refused. Like every catalog write it resolves on local durability and the
 * upload that follows can neither fail nor roll it back.
 */
export const putProjectMcpDefault = async (
  deps: WorkspaceCatalogWriteDeps,
  target: ProjectMcpDefaultTarget,
  access: ProjectMcpDefaultAccess,
  ids: readonly McpServerId[]
): Promise<void> => {
  if (target.workspaceId !== deps.workspaceId) {
    throw new McpDefaultWriteError('workspace_mismatch', 'Project');
  }
  const management = resolveProjectMcpDefaultManagement(target, access);
  if (management.kind !== 'manage') throw new McpDefaultWriteError('forbidden', 'Project');
  const value = normalizeMcpDefaultSelection({ ids });
  if (!value) throw new McpDefaultWriteError('invalid_selection', 'Project');
  await putRow(deps, workspaceFlockKeys.projectMcpDefault(management.projectKey), value);
};

/**
 * Replace one machine's default MCP selection; `[]` turns every default off on
 * that machine. Resolves on local durability; upload runs best effort.
 */
export const putMachineMcpDefault = async (
  deps: WorkspaceCatalogWriteDeps,
  target: MachineMcpDefaultTarget,
  access: MachineMcpDefaultAccess,
  ids: readonly McpServerId[]
): Promise<void> => {
  if (target.workspaceId !== deps.workspaceId) {
    throw new McpDefaultWriteError('workspace_mismatch', 'Machine');
  }
  const management = resolveMachineMcpDefaultManagement(target, access);
  if (management.kind !== 'manage') throw new McpDefaultWriteError('forbidden', 'Machine');
  const value = normalizeMcpDefaultSelection({ ids });
  if (!value) throw new McpDefaultWriteError('invalid_selection', 'Machine');
  await putFlockRow(
    deps,
    getMachineFlockDocId(deps.workspaceId, management.machineId),
    machineFlockKeys.mcpDefault(),
    value,
    'Machine Flock'
  );
};
