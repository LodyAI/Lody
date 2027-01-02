import {
  buildBotSessionAgentFields,
  buildHumanMessageAuthor,
  DEFAULT_MEMORY_INDEX_CONTENT,
  LODY_MEMORY_PROVIDER_ID,
  MEMORY_INDEX_FILE,
  createSessionBotMarker,
  formatBotHandoverWakePrompt,
  getServerNow,
  getSessionRoomId,
  type AgentConfigId,
  type AgentConfigMeta,
  type BotId,
  type LocalMemoryRepoDoc,
  type MachineId,
  type MemoryBinding,
  type ScheduleRegistryRow,
  type SessionId,
  type SessionMeta,
  type SessionToCreate,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { useNavigate } from '@tanstack/react-router';
import { useAtomValue, useStore } from 'jotai';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { v4 as uuid } from 'uuid';
import { getAllAgentConfigAtom } from '@/atoms';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { createBotMemoryRepo, useMemoryRepoActions } from '@/hooks/use-memory-catalog';
import { useSchedules } from '@/hooks/use-schedules';
import { useSessionActions, type SessionActions } from '@/hooks/use-session-actions';
import { useWorkspaceBotActions } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { openScheduleRepository } from '@/lib/schedule-repository-client';
import { toast } from '@/lib/toast';
import {
  deleteWorkspaceBotAvatar,
  rebindWorkspaceBotWorkflows,
  writeWorkspaceBotAvatar,
  writeWorkspaceBotWorkItem,
  type WorkspaceCatalogWriteDeps,
} from '@/lib/workspace-catalog-write';
import { resolveBotAgentConfig } from './bot-run-config';

export interface BotSessionCreateInput {
  readonly userId: string;
  readonly machineId: MachineId;
  readonly botId: BotId;
  readonly title: string;
  readonly contextKey?: string;
  readonly agentConfig?: AgentConfigMeta | null;
  readonly fallbackAgentConfigId?: WorkspaceBot['agentConfigId'];
}

export function buildBotSessionCreateParams({
  userId,
  machineId,
  botId,
  title,
  contextKey,
  agentConfig,
  fallbackAgentConfigId,
}: BotSessionCreateInput): SessionToCreate {
  return {
    userId,
    machineId,
    ...buildBotSessionAgentFields(agentConfig, fallbackAgentConfigId),
    title,
    bot: createSessionBotMarker({ botId, ...(contextKey ? { contextKey } : {}) }),
  };
}

export function createBotSession(
  createSession: SessionActions['createSession'],
  input: BotSessionCreateInput
) {
  return createSession(buildBotSessionCreateParams(input));
}

export type BotProfileUpdatePatch = Partial<
  Omit<
    WorkspaceBot,
    'v' | 'id' | 'kind' | 'ownerUserId' | 'activeSessionId' | 'createdAt' | 'updatedAt' | 'revision'
  >
> & {
  readonly name: string;
};

/**
 * Persists a Bot custom avatar change into lazy `{workspaceId}:ba` and returns
 * the updated `avatarRev` token for `WorkspaceBot` (leaving `currentAvatarRev`
 * untouched when the image did not change).
 */
export async function syncBotAvatarMutation(args: {
  readonly runtime: WorkspaceCatalogWriteDeps;
  readonly botId: BotId;
  readonly currentAvatarRev: string | undefined;
  readonly currentAvatarUrl: string | null;
  readonly nextAvatarUrl: string | null | undefined;
}): Promise<string | undefined> {
  const normalizedNext = args.nextAvatarUrl?.trim() || null;
  const normalizedCurrent = args.currentAvatarUrl?.trim() || null;
  if (normalizedNext === normalizedCurrent) return args.currentAvatarRev;
  if (!normalizedNext) {
    await deleteWorkspaceBotAvatar(args.runtime, args.botId);
    return undefined;
  }
  return await writeWorkspaceBotAvatar(args.runtime, args.botId, normalizedNext);
}

export async function saveBotProfileAndTitle({
  bot,
  patch,
  upsertBot,
  updateSessionMetadata,
}: {
  readonly bot: WorkspaceBot;
  readonly patch: BotProfileUpdatePatch;
  readonly upsertBot: (next: WorkspaceBot) => Promise<void>;
  readonly updateSessionMetadata: SessionActions['updateSessionMetadata'];
}): Promise<WorkspaceBot> {
  const next: WorkspaceBot = {
    ...bot,
    ...patch,
    updatedAt: Date.now(),
    revision: bot.revision + 1,
  };
  await upsertBot(next);
  void updateSessionMetadata(bot.activeSessionId, { title: patch.name }).catch(() => {});
  return next;
}

async function retargetBotSchedules(args: {
  readonly runtime: WorkspaceRuntime;
  readonly scheduleRows: readonly ScheduleRegistryRow[];
  readonly userId: string;
  readonly previousSessionId: SessionId;
  readonly nextSessionId: SessionId;
  readonly nextMachineId?: MachineId;
  readonly nextAgentConfigId?: string;
  readonly nextMemoryBinding?: MemoryBinding;
  readonly clearLocalProject?: boolean;
  readonly activityPrefix: 'bot-reset' | 'bot-switch';
}): Promise<void> {
  const attached = args.scheduleRows.filter(
    (row) =>
      row.ownerId === args.userId &&
      !row.scheduledMessage &&
      row.destination.kind === 'existing_session' &&
      row.destination.sessionId === args.previousSessionId
  );
  if (attached.length === 0) return;
  try {
    const repo = await openScheduleRepository(args.runtime);
    const now = getServerNow();
    for (const row of attached) {
      await args.runtime
        .withScheduleStore(row.scheduleId, async () => {
          const doc = await repo.owned(row.scheduleId, args.userId);
          const def = doc.definition;
          const keepProject =
            Boolean(def.project) && (!args.clearLocalProject || def.project?.kind !== 'local');
          await repo.save({
            scheduleId: row.scheduleId,
            actorId: args.userId,
            now,
            activationId: uuid(),
            activityId: `${args.activityPrefix}-${row.scheduleId}`,
            draft: {
              title: def.title,
              prompt: doc.prompt,
              trigger: def.trigger,
              machineId: args.nextMachineId ?? def.machineId,
              agent: {
                ...def.agent,
                ...(args.nextAgentConfigId ? { agentConfigId: args.nextAgentConfigId } : {}),
                ...(args.nextMemoryBinding !== undefined ? { memory: args.nextMemoryBinding } : {}),
              },
              ...(keepProject && def.project ? { project: def.project } : {}),
              ...(def.mcpServerIds !== undefined ? { mcpServerIds: def.mcpServerIds } : {}),
              destination: { kind: 'existing_session', sessionId: args.nextSessionId },
              misfirePolicy: def.misfirePolicy,
              overlapPolicy: def.overlapPolicy,
              retryPolicy: def.retryPolicy,
            },
          });
        })
        .catch(() => {});
    }
  } catch {
    // Best-effort retargeting; never block Bot conversation reset or machine switch.
  }
}

/**
 * Shared transition hook for Bot conversation reset and Bot machine switching:
 * `createBotSession -> markSessionRead(max(prev, now)) -> upsertBot -> retargetBotSchedules -> archiveSession`.
 */
function useCommitBotSessionTransition() {
  const store = useStore();
  const userId = useWorkspaceLocalAccountId();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const schedules = useSchedules();
  const { createSession, archiveSession, markSessionRead } = useSessionActions();
  const { upsert: upsertBot } = useWorkspaceBotActions();

  return useCallback(
    async (params: {
      readonly bot: WorkspaceBot;
      readonly nextMachineId: MachineId;
      readonly agentConfig?: AgentConfigMeta | null;
      readonly fallbackAgentConfigId?: AgentConfigId;
      readonly nextMemoryBinding?: MemoryBinding;
      readonly clearLocalProject?: boolean;
      readonly activityPrefix: 'bot-reset' | 'bot-switch';
    }): Promise<WorkspaceBot> => {
      if (!userId) throw new Error('Workspace account is unavailable.');
      const previousSessionId = params.bot.activeSessionId;
      const prevSession = store.get(sessionMetaCacheAtom)[getSessionRoomId(previousSessionId)] as
        | SessionMeta
        | undefined;
      const prevLastReadAt =
        typeof prevSession?.lastReadAt === 'number' && Number.isFinite(prevSession.lastReadAt)
          ? prevSession.lastReadAt
          : 0;

      const created = await createBotSession(createSession, {
        userId,
        machineId: params.nextMachineId,
        botId: params.bot.id,
        title: params.bot.name,
        agentConfig: params.agentConfig,
        fallbackAgentConfigId: params.fallbackAgentConfigId,
      });

      await markSessionRead(created.sessionId, Math.max(prevLastReadAt, getServerNow())).catch(
        () => {}
      );

      const nextAgentConfigId = params.agentConfig?.id ?? params.fallbackAgentConfigId;
      const { agentConfigId: _dropped, ...baseBot } = params.bot;
      const nextBot: WorkspaceBot = {
        ...baseBot,
        machineId: params.nextMachineId,
        activeSessionId: created.sessionId,
        ...(nextAgentConfigId ? { agentConfigId: nextAgentConfigId } : {}),
        ...(params.nextMemoryBinding !== undefined ? { memory: params.nextMemoryBinding } : {}),
        updatedAt: Date.now(),
        revision: params.bot.revision + 1,
      };
      await upsertBot(nextBot);

      if (runtime) {
        void rebindWorkspaceBotWorkflows(
          runtime,
          params.bot.id,
          previousSessionId,
          created.sessionId,
          getServerNow()
        ).catch(() => {});
        void retargetBotSchedules({
          runtime,
          scheduleRows: schedules.rows,
          userId,
          previousSessionId,
          nextSessionId: created.sessionId,
          nextMachineId: params.nextMachineId,
          ...(nextAgentConfigId ? { nextAgentConfigId } : {}),
          ...(params.nextMemoryBinding !== undefined
            ? { nextMemoryBinding: params.nextMemoryBinding }
            : {}),
          clearLocalProject: params.clearLocalProject,
          activityPrefix: params.activityPrefix,
        });
      }

      void archiveSession(previousSessionId, { includeOpenedSessions: false }).catch(() => {});
      return nextBot;
    },
    [
      archiveSession,
      createSession,
      markSessionRead,
      runtime,
      schedules.rows,
      store,
      upsertBot,
      userId,
    ]
  );
}

/** Creates a fresh underlying conversation for an existing `WorkspaceBot` and archives the previous shell. */
export function useResetBotConversation() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const userId = useWorkspaceLocalAccountId();
  const allExecutorConfigs = useAtomValue(getAllAgentConfigAtom);
  const commitTransition = useCommitBotSessionTransition();
  const [creating, setCreating] = useState(false);

  const resetBotConversation = useCallback(
    async (
      bot: WorkspaceBot,
      options?: { workspaceSlug?: string | null; onCreated?: (botId: BotId) => void }
    ): Promise<SessionId | null> => {
      if (creating || !userId) return null;
      setCreating(true);
      try {
        const { agentConfig, fallbackAgentConfigId } = resolveBotAgentConfig(allExecutorConfigs, {
          machineId: bot.machineId,
          agentConfigId: bot.agentConfigId,
        });
        const nextBot = await commitTransition({
          bot,
          nextMachineId: bot.machineId,
          agentConfig,
          fallbackAgentConfigId,
          activityPrefix: 'bot-reset',
        });
        if (options?.onCreated) {
          options.onCreated(bot.id);
        } else if (options?.workspaceSlug) {
          void navigate({
            to: '/$workspaceName/bots/$botId',
            params: { workspaceName: options.workspaceSlug, botId: bot.id },
          });
        }
        return nextBot.activeSessionId;
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : t('bot.onboarding.createFailed', 'Could not start your Bot. Please try again.')
        );
        return null;
      } finally {
        setCreating(false);
      }
    },
    [allExecutorConfigs, commitTransition, creating, navigate, t, userId]
  );

  return { resetBotConversation, creating };
}

export type BotMachineSwitchMemoryPlan =
  | { readonly kind: 'keep' }
  | { readonly kind: 'upgrade_to_cloud'; readonly sourceRepo: LocalMemoryRepoDoc }
  | { readonly kind: 'copy_local'; readonly sourceRepo: LocalMemoryRepoDoc }
  | { readonly kind: 'create_fresh'; readonly storageKind: 'local' | 'cloud' };

export interface SwitchBotMachineInput {
  readonly bot: WorkspaceBot;
  /** Non-null Lody Agent on the target host; target machine is derived from `machineId`. */
  readonly targetAgentConfig: AgentConfigMeta;
  readonly memoryPlan: BotMachineSwitchMemoryPlan;
}

const LOCAL_MEMORY_READ_CONCURRENCY = 4;

/** Switches an existing `WorkspaceBot` onto a new host machine while preserving its identity and URL. */
export function useSwitchBotMachine() {
  const userId = useWorkspaceLocalAccountId();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const memoryActions = useMemoryRepoActions();
  const commitTransition = useCommitBotSessionTransition();
  const [switching, setSwitching] = useState(false);

  const switchBotMachine = useCallback(
    async ({
      bot,
      targetAgentConfig,
      memoryPlan,
    }: SwitchBotMachineInput): Promise<WorkspaceBot> => {
      if (switching) throw new Error('A machine switch is already in progress.');
      if (!userId || !runtime || !workspaceId || runtime.workspaceId !== workspaceId) {
        throw new Error('Workspace runtime is unavailable.');
      }
      const targetMachineId = targetAgentConfig.machineId;
      if (targetMachineId === bot.machineId) return bot;

      setSwitching(true);
      try {
        const visibility = bot.kind === 'specialist' ? bot.visibility : 'private';
        let nextMemoryBinding: MemoryBinding | undefined = bot.memory;

        if (memoryPlan.kind === 'upgrade_to_cloud') {
          const migrated = await memoryActions.migrateStorage(
            memoryPlan.sourceRepo.storage.machineId,
            { memoryId: memoryPlan.sourceRepo.id, targetKind: 'cloud' }
          );
          if (!migrated.ok) {
            throw new Error(migrated.error || 'Could not move memory repository to Cloud.');
          }
        } else if (memoryPlan.kind === 'copy_local') {
          const sourceMachineId = memoryPlan.sourceRepo.storage.machineId;
          const listed = await memoryActions.listFiles(sourceMachineId, {
            memoryId: memoryPlan.sourceRepo.id,
          });
          if (!listed.ok) {
            throw new Error(listed.error || 'Could not list files in source memory repository.');
          }
          const paths = (listed.entries ?? [])
            .filter((entry) => entry.kind === 'file')
            .map((entry) => entry.path);
          const files: Record<string, string> = {};
          let cursor = 0;
          await Promise.all(
            Array.from(
              { length: Math.min(LOCAL_MEMORY_READ_CONCURRENCY, Math.max(1, paths.length)) },
              async () => {
                while (cursor < paths.length) {
                  const relPath = paths[cursor++]!;
                  const res = await memoryActions.readFile(sourceMachineId, {
                    memoryId: memoryPlan.sourceRepo.id,
                    path: relPath,
                  });
                  if (!res.ok) throw new Error(res.error || `Could not read ${relPath}.`);
                  if (!res.file) throw new Error(`Could not read ${relPath}.`);
                  files[relPath] = res.file.content;
                }
              }
            )
          );
          if (files[MEMORY_INDEX_FILE] === undefined) {
            files[MEMORY_INDEX_FILE] = DEFAULT_MEMORY_INDEX_CONTENT;
          }
          const created = await memoryActions.createRepo(targetMachineId, {
            name: memoryPlan.sourceRepo.name,
            ...(memoryPlan.sourceRepo.description
              ? { description: memoryPlan.sourceRepo.description }
              : {}),
            visibility,
            storageKind: 'local',
            initialFiles: files,
          });
          if (!created.ok) {
            throw new Error(created.error || 'Could not copy local memory to the target machine.');
          }
          if (!created.repo) {
            throw new Error('Could not copy local memory to the target machine.');
          }
          nextMemoryBinding = { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: created.repo.id };
        } else if (memoryPlan.kind === 'create_fresh') {
          const createdMemory = await createBotMemoryRepo({
            runtime,
            workspaceId: workspaceId as WorkspaceId,
            machineId: targetMachineId,
            name: bot.name,
            ...(bot.description ? { description: bot.description } : {}),
            visibility,
            storageKind: memoryPlan.storageKind,
          });
          nextMemoryBinding = createdMemory.binding;
        }

        return await commitTransition({
          bot,
          nextMachineId: targetMachineId,
          agentConfig: targetAgentConfig,
          fallbackAgentConfigId: targetAgentConfig.id,
          nextMemoryBinding,
          clearLocalProject: true,
          activityPrefix: 'bot-switch',
        });
      } finally {
        setSwitching(false);
      }
    },
    [commitTransition, memoryActions, runtime, switching, userId, workspaceId]
  );

  return { switchBotMachine, switching };
}

/**
 * Hands an existing standalone session over to a Bot without interrupting any
 * active ACP turn: tags `openedByBotId`, registers a linked `BotWorkItem` in
 * the Bot's state Flock, and dispatches a structured `<bot_handover>` wake to
 * `bot.activeSessionId`.
 */
export function useHandSessionToBot() {
  const { t } = useTranslation();
  const store = useStore();
  const userId = useWorkspaceLocalAccountId();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { updateSessionMetadata, addSessionHistory, requestSessionDispatch } = useSessionActions();

  const handSessionToBot = useCallback(
    async (
      sessionId: SessionId,
      bot: WorkspaceBot,
      options?: { readonly goal?: string }
    ): Promise<boolean> => {
      if (!runtime || !userId) {
        toast.error(t('bot.handover.failedToast', 'Could not hand session over to Bot.'));
        return false;
      }
      const targetMeta = store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId)] as
        | SessionMeta
        | undefined;
      if (!targetMeta || targetMeta.isArchived || targetMeta.bot) {
        return false;
      }
      const now = getServerNow();
      try {
        await updateSessionMetadata(sessionId, { openedByBotId: bot.id, workItemId: sessionId });
        const title = targetMeta.title?.trim() || 'Untitled session';
        const isRunning = targetMeta.status?.type === 'running';
        await writeWorkspaceBotWorkItem(runtime, bot.id, {
          id: sessionId,
          title,
          stage: isRunning ? 'working' : 'review',
          origin: 'chat',
          mode: 'delegated',
          ...(options?.goal?.trim() ? { summary: options.goal.trim().slice(0, 240) } : {}),
          createdAt: now,
          updatedAt: now,
        });

        const botSessionMeta = store.get(sessionMetaCacheAtom)[
          getSessionRoomId(bot.activeSessionId)
        ] as SessionMeta | undefined;
        const prompt = formatBotHandoverWakePrompt({
          sessionId,
          sessionTitle: title,
          machineId: targetMeta.machineId,
          branchName: targetMeta.branchName ?? undefined,
          prUrl: targetMeta.pullRequests?.[0]?.url ?? undefined,
          goal: options?.goal,
        });
        const inputConfig = {
          prompt,
          inputBlocks: [{ type: 'text' as const, text: prompt }],
          ...(botSessionMeta?.agentConfigId
            ? { agentConfigId: botSessionMeta.agentConfigId }
            : bot.agentConfigId
              ? { agentConfigId: bot.agentConfigId }
              : {}),
          cliType: botSessionMeta?.cliType ?? 'builtin',
          agentType: botSessionMeta?.agentType ?? 'sorbet',
          chainDepth: 0,
        };
        const createdEntry = await addSessionHistory(
          bot.activeSessionId,
          {
            role: 'user',
            timestamp: new Date(now).toISOString(),
            status: 'pending',
            read: false,
            userId,
            author: buildHumanMessageAuthor(userId),
            items: [{ type: 'text', text: prompt }],
            inputConfig,
            fileDiff: [],
            finished: true,
          },
          { dispatch: true }
        );
        void requestSessionDispatch(bot.activeSessionId, createdEntry.id, {
          entry: createdEntry,
          inputConfig,
          machineId: bot.machineId,
        }).catch(() => {});

        toast.success(
          t('bot.handover.handedToast', 'Handed session to {{botName}}', {
            botName: bot.name,
          })
        );
        return true;
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : t('bot.handover.failedToast', 'Could not hand session over to Bot.')
        );
        return false;
      }
    },
    [addSessionHistory, requestSessionDispatch, runtime, store, t, updateSessionMetadata, userId]
  );

  return { handSessionToBot };
}
