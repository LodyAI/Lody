import { randomUUID } from 'node:crypto';
import {
  BOT_LIST_MAX_ITEMS,
  DEFAULT_MEMORY_INDEX_CONTENT,
  LODY_MEMORY_PROVIDER_ID,
  MEMORY_SOUL_FILE,
  SessionStatusFactory,
  buildDefaultSoulMarkdown,
  createSessionBotMarker,
  createSpecialistBotId,
  getServerNow,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  isLodyMemoryBinding,
  isMemoryRepoAccessibleToUser,
  isValidMemoryRepoId,
  isVerifiedSpecialistBot,
  normalizeBotRunConfig,
  normalizeBotSkillNames,
  normalizeMemoryRepoDoc,
  readMemoryRepoFromFlock,
  rebindBotActiveSessionWorkflowsInFlock,
  selectBotAgentConfig,
  serializeWorkspaceBotRow,
  verifyWorkspaceBot,
  type AgentConfigId,
  type AgentConfigMeta,
  type BotId,
  type BotRunConfig,
  type BotVisibility,
  type MachineId,
  type MachineMemoryRepoRequest,
  type MachineMemoryRepoResponse,
  type McpServerId,
  type MemoryBinding,
  type MemoryRepoDoc,
  type MemoryRepoId,
  type SessionBotContextKind,
  type SessionId,
  type SessionMeta,
  type VerifiedSpecialistBot,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import {
  readOwnedWorkspaceBotStrict,
  readVerifiedWorkspaceBotsFromRepo,
  withBotStateFlockWrite,
  writeVerifiedWorkspaceBot,
} from '@/bot/bot-catalog';
import { listMergedAgentConfigs } from '@/lib/agent-config-machine-flock';
import { getAuthContextOrThrow, withMachineRpcClient } from '@/lib/command-runtime';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import {
  getSessionCommandEnvironment,
  type DaemonWorkspace,
} from '@/lib/session-command-environment';
import type { McpCatalogWriteResult } from '@/lib/workspace-mcp-store';
import { formatErrorMessage } from '@/utils/format-error';
import { withKeyedLock } from '@/utils/keyed-lock';
import type { Logger } from '@/utils/logger';

const MAX_SPECIALIST_BOTS_PER_OWNER = BOT_LIST_MAX_ITEMS;
const workspaceBotWriteQueues = new Map<string, Promise<void>>();

/** Creates a Bot conversation `SessionMeta` and initializes its `SessionDoc`. */
export async function createBotSessionDoc(args: {
  readonly manager: LoroDocumentManager;
  readonly machineId: MachineId;
  readonly ownerUserId: string;
  readonly botId: BotId | null;
  readonly title: string;
  readonly now: number;
  readonly agentConfig?: AgentConfigMeta | null;
  readonly fallbackAgentConfigId?: AgentConfigId;
  readonly cliType?: SessionMeta['cliType'];
  readonly agentType?: SessionMeta['agentType'];
  readonly contextKind?: Exclude<SessionBotContextKind, 'chat'>;
  readonly contextKey?: string;
  readonly lastReadAt?: number;
  readonly extraMeta?: Partial<
    Pick<SessionMeta, 'historyBackend' | 'project' | 'repoFullName' | 'baseBranch'>
  >;
}): Promise<{ readonly sessionId: SessionId; readonly meta: SessionMeta }> {
  const { manager, machineId, ownerUserId, botId, title, now } = args;
  const sessionId = randomUUID() as SessionId;
  const resolvedAgentConfigId = args.agentConfig?.id ?? args.fallbackAgentConfigId;
  const agentFields: Pick<SessionMeta, 'agentConfigId' | 'cliType' | 'agentType'> = {
    ...(resolvedAgentConfigId ? { agentConfigId: resolvedAgentConfigId } : {}),
    cliType: args.agentConfig?.cliType ?? args.cliType ?? 'builtin',
    agentType: args.agentConfig?.agentType ?? args.agentType ?? 'sorbet',
  };
  const meta: SessionMeta = {
    id: sessionId,
    machineId,
    createdAt: new Date(now).toISOString(),
    userId: ownerUserId,
    status: SessionStatusFactory.idle(),
    isArchived: false,
    title: title.slice(0, 140),
    titleSource: 'user',
    ...agentFields,
    ...(args.extraMeta ?? {}),
    unreadMessageAt: null,
    ...(args.lastReadAt !== undefined ? { lastReadAt: args.lastReadAt } : {}),
    bot: createSessionBotMarker({
      ...(botId ? { botId } : {}),
      ...(args.contextKind ? { contextKind: args.contextKind } : {}),
      ...(args.contextKey ? { contextKey: args.contextKey } : {}),
    }),
  };

  await manager.repo.upsertDocMeta(getSessionRoomId(sessionId), meta);
  await manager.getOrCreateSessionDoc(sessionId);
  return { sessionId, meta };
}

/** Archives an existing alive session without resurrecting deleted rooms. */
export async function archiveSessionBestEffort(
  manager: LoroDocumentManager,
  sessionId: SessionId | null | undefined,
  logger?: Logger,
  tag?: string
): Promise<void> {
  if (!sessionId) return;
  try {
    const meta = await getAliveDocMeta<SessionMeta>(manager, getSessionRoomId(sessionId));
    if (!meta) return;
    await manager.repo.upsertDocMeta(getSessionRoomId(sessionId), { isArchived: true });
  } catch (error) {
    logger?.debug(
      `[${tag ?? 'bot-lifecycle'}] Failed to archive session ${sessionId}: ${formatErrorMessage(error)}`
    );
  }
}

function buildVerifiedSpecialistBot(
  raw: WorkspaceBot,
  workspaceId: WorkspaceId
): VerifiedSpecialistBot {
  const serialized = serializeWorkspaceBotRow(raw);
  const verified = verifyWorkspaceBot(serialized, workspaceId);
  if (!verified || !isVerifiedSpecialistBot(verified)) {
    throw new Error(`Invalid Specialist Bot record: ${raw.id}`);
  }
  return verified;
}

async function readValidatedMemoryRepo(args: {
  readonly daemon: DaemonWorkspace;
  readonly workspaceId: WorkspaceId;
  readonly memoryId: string;
  readonly requesterUserId: string;
}): Promise<MemoryRepoDoc> {
  const { daemon, workspaceId, memoryId, requesterUserId } = args;
  if (!isValidMemoryRepoId(memoryId)) {
    throw new Error(`Invalid Lody Memory repository ID: ${memoryId}`);
  }
  const handle = await daemon.manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
  const repo = readMemoryRepoFromFlock(handle.flock, memoryId as MemoryRepoId);
  if (!repo || repo.isArchived || !isMemoryRepoAccessibleToUser(repo, requesterUserId)) {
    throw new Error(`Lody Memory repository not found or not accessible: ${memoryId}`);
  }
  return repo;
}

async function requestRemoteMemoryRepo(args: {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly request: MachineMemoryRepoRequest;
  readonly actionDescription: string;
}): Promise<Extract<MachineMemoryRepoResponse, { ok: true }>> {
  const auth = getAuthContextOrThrow('mcp');
  const response = await withMachineRpcClient(
    { auth, workspaceId: args.workspaceId, machineId: args.machineId },
    async (client) => await client.requestMemoryRepo(args.request)
  );
  if (!response || !response.ok) {
    throw new Error(
      response && !response.ok
        ? response.error
        : `Target machine ${args.machineId} did not answer while ${args.actionDescription}`
    );
  }
  return response;
}

async function createBotMemoryForMachine(args: {
  readonly daemon: DaemonWorkspace;
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly requesterUserId: string;
  readonly name: string;
  readonly description?: string;
  readonly visibility: BotVisibility;
  readonly storageKind?: 'local' | 'cloud';
  readonly initialSoul: string;
  readonly requireMemory: boolean;
}): Promise<MemoryBinding | undefined> {
  const {
    daemon,
    workspaceId,
    machineId,
    requesterUserId,
    name,
    description,
    visibility,
    storageKind,
    initialSoul,
    requireMemory,
  } = args;

  if (machineId === daemon.machineId) {
    if (!daemon.memoryRepos) {
      if (requireMemory) {
        throw new Error('Lody Memory repository service is unavailable on this machine');
      }
      return undefined;
    }
    const created = await daemon.memoryRepos.createRepo(
      {
        name,
        ...(description ? { description } : {}),
        visibility,
        storageKind: storageKind ?? 'local',
        initialSoul,
        initialIndex: DEFAULT_MEMORY_INDEX_CONTENT,
      },
      requesterUserId
    );
    return { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: created.id };
  }

  if (getSessionCommandEnvironment()) {
    if (requireMemory) {
      throw new Error(`Cannot create Lody Memory repository on remote machine ${machineId}`);
    }
    return undefined;
  }

  const response = await requestRemoteMemoryRepo({
    workspaceId,
    machineId,
    actionDescription: 'creating Lody Memory repository',
    request: {
      action: 'createRepo',
      workspaceId,
      name,
      ...(description ? { description } : {}),
      visibility,
      storageKind: storageKind ?? 'local',
      initialSoul,
      initialIndex: DEFAULT_MEMORY_INDEX_CONTENT,
    },
  });
  const repo = response.repo ? normalizeMemoryRepoDoc(response.repo) : null;
  if (!repo) {
    throw new Error('Could not create Lody Memory repository on target machine');
  }
  return { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: repo.id };
}

async function writeBotSoulToMemory(args: {
  readonly daemon: DaemonWorkspace;
  readonly workspaceId: WorkspaceId;
  readonly memoryId: MemoryRepoId;
  readonly requesterUserId: string;
  readonly soul: string;
}): Promise<void> {
  const { daemon, workspaceId, memoryId, requesterUserId, soul } = args;
  const repo = await readValidatedMemoryRepo({
    daemon,
    workspaceId,
    memoryId,
    requesterUserId,
  });

  if (repo.storage.kind === 'cloud' || repo.storage.machineId === daemon.machineId) {
    if (!daemon.memoryRepos) {
      throw new Error('Lody Memory repository service is unavailable on this machine');
    }
    await daemon.memoryRepos.writeFile(memoryId, requesterUserId, MEMORY_SOUL_FILE, soul, {
      mode: 'replace',
    });
    return;
  }

  if (getSessionCommandEnvironment()) {
    throw new Error(
      `Lody Memory repository ${memoryId} lives on machine ${repo.storage.machineId} and cannot be edited from this local-only workspace`
    );
  }

  await requestRemoteMemoryRepo({
    workspaceId,
    machineId: repo.storage.machineId,
    actionDescription: 'saving SOUL.md',
    request: {
      action: 'writeFile',
      workspaceId,
      memoryId,
      path: MEMORY_SOUL_FILE,
      content: soul,
      mode: 'replace',
    },
  });
}

function syncEnabledForWrite(): boolean {
  return !getSessionCommandEnvironment();
}

export async function createSpecialistBot(args: {
  readonly daemon: DaemonWorkspace;
  readonly workspaceId: WorkspaceId;
  readonly requesterUserId: string;
  readonly name: string;
  readonly description?: string;
  readonly soul?: string;
  readonly instructions?: string;
  readonly visibility: BotVisibility;
  readonly machineId: MachineId;
  readonly agentConfig: AgentConfigMeta;
  readonly memoryId?: string;
  readonly storageKind?: 'local' | 'cloud';
  readonly mcpServerIds?: readonly McpServerId[];
  readonly skillNames?: readonly string[];
  readonly runConfig?: BotRunConfig;
}): Promise<{ readonly bot: VerifiedSpecialistBot; readonly writeResult: McpCatalogWriteResult }> {
  const { daemon, workspaceId, requesterUserId, machineId, agentConfig } = args;
  return await withKeyedLock(workspaceBotWriteQueues, workspaceId, async () => {
    const existingBots = await readVerifiedWorkspaceBotsFromRepo(daemon.manager.repo, workspaceId);
    const activeOwnedSpecialists = existingBots.filter(
      (bot) => !bot.isArchived && bot.kind === 'specialist' && bot.ownerUserId === requesterUserId
    );
    if (activeOwnedSpecialists.length >= MAX_SPECIALIST_BOTS_PER_OWNER) {
      throw new Error(
        `Active Specialist Bot limit (${MAX_SPECIALIST_BOTS_PER_OWNER}) reached for this workspace. Archive an unused Specialist Bot first.`
      );
    }

    const cleanName = args.name.trim();
    const cleanDescription = args.description?.trim() || undefined;
    const skillNames = normalizeBotSkillNames(args.skillNames);
    const runConfig = args.runConfig ? normalizeBotRunConfig(args.runConfig) : undefined;

    let memoryBinding: MemoryBinding | undefined;
    if (args.memoryId) {
      const repo = await readValidatedMemoryRepo({
        daemon,
        workspaceId,
        memoryId: args.memoryId,
        requesterUserId,
      });
      memoryBinding = { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: repo.id };
      if (args.soul !== undefined) {
        await writeBotSoulToMemory({
          daemon,
          workspaceId,
          memoryId: repo.id,
          requesterUserId,
          soul: args.soul,
        });
      }
    } else {
      const initialSoul =
        args.soul !== undefined
          ? args.soul
          : buildDefaultSoulMarkdown({
              name: cleanName,
              role: cleanDescription,
              instructions: args.instructions,
            });
      memoryBinding = await createBotMemoryForMachine({
        daemon,
        workspaceId,
        machineId,
        requesterUserId,
        name: cleanName,
        description: cleanDescription,
        visibility: args.visibility,
        storageKind: args.storageKind,
        initialSoul,
        requireMemory:
          args.soul !== undefined ||
          args.instructions !== undefined ||
          args.storageKind !== undefined,
      });
    }

    const now = getServerNow();
    const botId = createSpecialistBotId(requesterUserId, randomUUID());
    const createdSession = await createBotSessionDoc({
      manager: daemon.manager,
      machineId,
      ownerUserId: requesterUserId,
      botId,
      title: cleanName,
      agentConfig,
      now,
    });

    const newBot = buildVerifiedSpecialistBot(
      {
        v: 1,
        id: botId,
        kind: 'specialist',
        ownerUserId: requesterUserId,
        visibility: args.visibility,
        name: cleanName,
        ...(cleanDescription ? { description: cleanDescription } : {}),
        activeSessionId: createdSession.sessionId,
        machineId,
        agentConfigId: agentConfig.id,
        ...(runConfig ? { runConfig } : {}),
        ...(memoryBinding ? { memory: memoryBinding } : {}),
        ...(args.mcpServerIds !== undefined ? { mcpServerIds: args.mcpServerIds } : {}),
        ...(skillNames ? { skillNames } : {}),
        createdAt: now,
        updatedAt: now,
        revision: 1,
      },
      workspaceId
    );

    let writeResult: McpCatalogWriteResult;
    try {
      writeResult = await writeVerifiedWorkspaceBot(daemon.manager.repo, workspaceId, newBot, {
        sync: syncEnabledForWrite(),
      });
    } catch (error) {
      await archiveSessionBestEffort(daemon.manager, createdSession.sessionId);
      throw error;
    }

    return { bot: newBot, writeResult };
  });
}

export async function updateSpecialistBot(args: {
  readonly daemon: DaemonWorkspace;
  readonly workspaceId: WorkspaceId;
  readonly requesterUserId: string;
  readonly botId: BotId;
  readonly name?: string;
  readonly description?: string;
  readonly soul?: string;
  readonly visibility?: BotVisibility;
  readonly agentConfigId?: AgentConfigId;
  readonly memoryId?: string | null;
  readonly mcpServerIds?: readonly McpServerId[] | null;
  readonly skillNames?: readonly string[] | null;
  readonly runConfig?: BotRunConfig | null;
}): Promise<{
  readonly bot: VerifiedSpecialistBot;
  readonly soulUpdated: boolean;
  readonly writeResult: McpCatalogWriteResult;
}> {
  const { daemon, workspaceId, requesterUserId, botId } = args;
  return await withKeyedLock(workspaceBotWriteQueues, workspaceId, async () => {
    const existing = await readOwnedWorkspaceBotStrict({
      repo: daemon.manager.repo,
      workspaceId,
      botId,
      requesterUserId,
      kind: 'specialist',
    });

    const nextName = args.name !== undefined ? args.name.trim() : existing.name;
    const nextDescription =
      args.description !== undefined ? args.description.trim() || undefined : existing.description;
    const nextVisibility = args.visibility ?? existing.visibility;
    const nextAgentConfigId = args.agentConfigId ?? existing.agentConfigId;
    const nextMcpServerIds =
      args.mcpServerIds === null
        ? undefined
        : args.mcpServerIds !== undefined
          ? args.mcpServerIds
          : existing.mcpServerIds;
    const nextSkillNames =
      args.skillNames === null
        ? undefined
        : args.skillNames !== undefined
          ? normalizeBotSkillNames(args.skillNames)
          : existing.skillNames;
    const nextRunConfig =
      args.runConfig === null
        ? undefined
        : args.runConfig !== undefined
          ? normalizeBotRunConfig(args.runConfig)
          : existing.runConfig;

    let nextMemory: MemoryBinding | undefined = existing.memory;
    if (args.memoryId === null) {
      nextMemory = undefined;
    } else if (typeof args.memoryId === 'string') {
      const repo = await readValidatedMemoryRepo({
        daemon,
        workspaceId,
        memoryId: args.memoryId,
        requesterUserId,
      });
      nextMemory = { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: repo.id };
    }

    let soulUpdated = false;
    if (args.soul !== undefined) {
      if (isLodyMemoryBinding(nextMemory)) {
        await writeBotSoulToMemory({
          daemon,
          workspaceId,
          memoryId: nextMemory.memoryId,
          requesterUserId,
          soul: args.soul,
        });
        soulUpdated = true;
      } else if (!nextMemory) {
        nextMemory = await createBotMemoryForMachine({
          daemon,
          workspaceId,
          machineId: existing.machineId,
          requesterUserId,
          name: nextName,
          description: nextDescription,
          visibility: nextVisibility,
          initialSoul: args.soul,
          requireMemory: true,
        });
        soulUpdated = true;
      } else {
        throw new Error(
          'Cannot update SOUL.md for a Bot bound to an external non-Lody memory provider'
        );
      }
    }

    const now = getServerNow();
    const updatedBot = buildVerifiedSpecialistBot(
      {
        ...existing,
        visibility: nextVisibility,
        name: nextName,
        description: nextDescription,
        agentConfigId: nextAgentConfigId,
        runConfig: nextRunConfig,
        memory: nextMemory,
        mcpServerIds: nextMcpServerIds,
        skillNames: nextSkillNames,
        updatedAt: now,
        revision: existing.revision + 1,
      },
      workspaceId
    );

    const writeResult = await writeVerifiedWorkspaceBot(
      daemon.manager.repo,
      workspaceId,
      updatedBot,
      {
        sync: syncEnabledForWrite(),
      }
    );
    if (args.name !== undefined && nextName !== existing.name) {
      await daemon.manager.repo
        .upsertDocMeta(getSessionRoomId(existing.activeSessionId), { title: nextName })
        .catch(() => {});
    }

    return { bot: updatedBot, soulUpdated, writeResult };
  });
}

export async function resetSpecialistBot(args: {
  readonly daemon: DaemonWorkspace;
  readonly workspaceId: WorkspaceId;
  readonly requesterUserId: string;
  readonly callerSessionId: SessionId;
  readonly botId: BotId;
}): Promise<{
  readonly bot: VerifiedSpecialistBot;
  readonly previousSessionId: SessionId;
  readonly sessionId: SessionId;
  readonly writeResult: McpCatalogWriteResult;
}> {
  const { daemon, workspaceId, requesterUserId, callerSessionId, botId } = args;
  return await withKeyedLock(workspaceBotWriteQueues, workspaceId, async () => {
    const existing = await readOwnedWorkspaceBotStrict({
      repo: daemon.manager.repo,
      workspaceId,
      botId,
      requesterUserId,
      kind: 'specialist',
    });
    if (existing.activeSessionId === callerSessionId) {
      throw new Error(
        'Cannot reset the currently active Bot conversation from inside itself. Reset it from your Primary Bot or another Bot instead.'
      );
    }

    const previousSessionId = existing.activeSessionId;
    const previousMeta = await getAliveDocMeta<SessionMeta>(
      daemon.manager,
      getSessionRoomId(previousSessionId)
    ).catch(() => undefined);
    const previousLastReadAt =
      typeof previousMeta?.lastReadAt === 'number' && Number.isFinite(previousMeta.lastReadAt)
        ? previousMeta.lastReadAt
        : 0;

    const configs = await listMergedAgentConfigs(daemon.manager.repo, workspaceId, [
      existing.machineId,
    ]).catch(() => []);
    const { agentConfig: matchedAgent, fallbackAgentConfigId } = selectBotAgentConfig(
      configs,
      { machineId: existing.machineId, agentConfigId: existing.agentConfigId },
      { allowE2eScripted: process.env.LODY_E2E === '1' }
    );

    const now = getServerNow();
    const createdSession = await createBotSessionDoc({
      manager: daemon.manager,
      machineId: existing.machineId,
      ownerUserId: requesterUserId,
      botId: existing.id,
      title: existing.name,
      agentConfig: matchedAgent,
      fallbackAgentConfigId,
      now,
      lastReadAt: Math.max(previousLastReadAt, now),
    });

    const nextBot = buildVerifiedSpecialistBot(
      {
        ...existing,
        activeSessionId: createdSession.sessionId,
        agentConfigId: matchedAgent?.id ?? fallbackAgentConfigId,
        updatedAt: now,
        revision: existing.revision + 1,
      },
      workspaceId
    );

    let writeResult: McpCatalogWriteResult;
    try {
      writeResult = await writeVerifiedWorkspaceBot(daemon.manager.repo, workspaceId, nextBot, {
        sync: syncEnabledForWrite(),
      });
    } catch (error) {
      await archiveSessionBestEffort(daemon.manager, createdSession.sessionId);
      throw error;
    }

    await withBotStateFlockWrite(daemon.manager.repo, workspaceId, existing.id, (flock) =>
      rebindBotActiveSessionWorkflowsInFlock(
        flock,
        previousSessionId,
        createdSession.sessionId,
        now
      )
    ).catch(() => {});

    await archiveSessionBestEffort(daemon.manager, previousSessionId);

    return {
      bot: nextBot,
      previousSessionId,
      sessionId: createdSession.sessionId,
      writeResult,
    };
  });
}

export async function archiveSpecialistBot(args: {
  readonly daemon: DaemonWorkspace;
  readonly workspaceId: WorkspaceId;
  readonly requesterUserId: string;
  readonly callerSessionId: SessionId;
  readonly botId: BotId;
}): Promise<
  | { readonly botId: BotId; readonly alreadyArchived: true }
  | {
      readonly botId: BotId;
      readonly alreadyArchived: false;
      readonly archivedSessionId: SessionId;
      readonly writeResult: McpCatalogWriteResult;
    }
> {
  const { daemon, workspaceId, requesterUserId, callerSessionId, botId } = args;
  return await withKeyedLock(workspaceBotWriteQueues, workspaceId, async () => {
    const existing = await readOwnedWorkspaceBotStrict({
      repo: daemon.manager.repo,
      workspaceId,
      botId,
      requesterUserId,
      kind: 'specialist',
      allowArchived: true,
    });
    if (existing.isArchived) {
      return { botId: existing.id, alreadyArchived: true };
    }
    if (existing.activeSessionId === callerSessionId) {
      throw new Error(
        'Cannot archive the currently active Bot conversation from inside itself. Archive it from your Primary Bot or another Bot instead.'
      );
    }

    const now = getServerNow();
    const archivedBot = buildVerifiedSpecialistBot(
      {
        ...existing,
        avatarRev: undefined,
        isArchived: true,
        updatedAt: now,
        revision: existing.revision + 1,
      },
      workspaceId
    );
    const writeResult = await writeVerifiedWorkspaceBot(
      daemon.manager.repo,
      workspaceId,
      archivedBot,
      { sync: syncEnabledForWrite() }
    );
    await archiveSessionBestEffort(daemon.manager, existing.activeSessionId);

    return {
      botId: existing.id,
      alreadyArchived: false,
      archivedSessionId: existing.activeSessionId,
      writeResult,
    };
  });
}
