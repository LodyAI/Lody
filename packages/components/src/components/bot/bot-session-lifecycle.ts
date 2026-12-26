import {
  createSessionBotMarker,
  getServerNow,
  getSessionRoomId,
  type AgentConfigMeta,
  type BotId,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type SessionToCreate,
  type WorkspaceBot,
} from '@lody/shared';
import { useNavigate } from '@tanstack/react-router';
import { useAtomValue, useStore } from 'jotai';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { v4 as uuid } from 'uuid';
import { getAllAgentConfigAtom } from '@/atoms';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useSchedules } from '@/hooks/use-schedules';
import { useSessionActions, type SessionActions } from '@/hooks/use-session-actions';
import { useWorkspaceBotActions } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { openScheduleRepository } from '@/lib/schedule-repository-client';
import { toast } from '@/lib/toast';
import {
  deleteWorkspaceBotAvatar,
  writeWorkspaceBotAvatar,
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
    agentConfigId: agentConfig?.id ?? fallbackAgentConfigId,
    cliType: agentConfig?.cliType ?? 'builtin',
    agentType: agentConfig?.agentType ?? 'sorbet',
    ...(agentConfig?.customAcp ? { customAcp: agentConfig.customAcp } : {}),
    ...(agentConfig?.runtimeOverrides ? { runtimeOverrides: agentConfig.runtimeOverrides } : {}),
    ...(agentConfig?.env ? { env: agentConfig.env } : {}),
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
  if (normalizedNext === normalizedCurrent) {
    return args.currentAvatarRev;
  }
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

/**
 * Creates a fresh underlying conversation for an existing `WorkspaceBot`, updates
 * `bot.activeSessionId` in Workspace Flock (keeping the Bot's identity, persona,
 * and permanent `/bots/$botId` URL intact), and archives the previous shell.
 */
export function useResetBotConversation() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const store = useStore();
  const userId = useWorkspaceLocalAccountId();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const allExecutorConfigs = useAtomValue(getAllAgentConfigAtom);
  const schedules = useSchedules();
  const { createSession, archiveSession, markSessionRead } = useSessionActions();
  const { upsert: upsertBot } = useWorkspaceBotActions();
  const [creating, setCreating] = useState(false);

  const resetBotConversation = useCallback(
    async (
      bot: WorkspaceBot,
      options?: { workspaceSlug?: string | null; onCreated?: (botId: BotId) => void }
    ): Promise<SessionId | null> => {
      if (creating || !userId) return null;
      setCreating(true);
      try {
        const previousSessionId = bot.activeSessionId;
        const previousSession = store.get(sessionMetaCacheAtom)[
          getSessionRoomId(previousSessionId)
        ] as SessionMeta | undefined;
        const previousLastReadAt =
          typeof previousSession?.lastReadAt === 'number' &&
          Number.isFinite(previousSession.lastReadAt)
            ? previousSession.lastReadAt
            : 0;
        const { agentConfig: matchedConfig, fallbackAgentConfigId } = resolveBotAgentConfig(
          allExecutorConfigs,
          { machineId: bot.machineId, agentConfigId: bot.agentConfigId }
        );
        const created = await createBotSession(createSession, {
          userId,
          machineId: bot.machineId,
          botId: bot.id,
          title: bot.name,
          agentConfig: matchedConfig,
          fallbackAgentConfigId,
        });

        // Seed `lastReadAt` before switching `activeSessionId` so historical settled
        // cross-member Bot collaboration messages do not resurface as unread on the
        // brand-new empty session.
        await markSessionRead(
          created.sessionId,
          Math.max(previousLastReadAt, getServerNow())
        ).catch(() => {});

        const nextAgentConfigId = matchedConfig?.id ?? fallbackAgentConfigId;
        const nextBot: WorkspaceBot = {
          ...bot,
          activeSessionId: created.sessionId,
          ...(nextAgentConfigId ? { agentConfigId: nextAgentConfigId } : {}),
          updatedAt: Date.now(),
          revision: bot.revision + 1,
        };
        if (!nextAgentConfigId) {
          delete (nextBot as { agentConfigId?: WorkspaceBot['agentConfigId'] }).agentConfigId;
        }
        await upsertBot(nextBot);

        // Retarget any standing Schedules owned by this user that pointed at the
        // Bot's previous conversation so scheduled triggers follow the new session.
        if (runtime) {
          const attachedSchedules = schedules.rows.filter(
            (row) =>
              row.ownerId === userId &&
              !row.scheduledMessage &&
              row.destination.kind === 'existing_session' &&
              row.destination.sessionId === previousSessionId
          );
          if (attachedSchedules.length > 0) {
            void (async () => {
              try {
                const repo = await openScheduleRepository(runtime);
                const now = getServerNow();
                for (const row of attachedSchedules) {
                  await runtime
                    .withScheduleStore(row.scheduleId, async () => {
                      const doc = await repo.owned(row.scheduleId, userId);
                      const def = doc.definition;
                      await repo.save({
                        scheduleId: row.scheduleId,
                        actorId: userId,
                        now,
                        activationId: uuid(),
                        activityId: `bot-reset-${row.scheduleId}`,
                        draft: {
                          title: def.title,
                          prompt: doc.prompt,
                          trigger: def.trigger,
                          machineId: def.machineId,
                          agent: def.agent,
                          ...(def.project ? { project: def.project } : {}),
                          ...(def.mcpServerIds !== undefined
                            ? { mcpServerIds: def.mcpServerIds }
                            : {}),
                          destination: { kind: 'existing_session', sessionId: created.sessionId },
                          misfirePolicy: def.misfirePolicy,
                          overlapPolicy: def.overlapPolicy,
                          retryPolicy: def.retryPolicy,
                        },
                      });
                    })
                    .catch(() => {});
                }
              } catch {
                // Best-effort retargeting; never block Bot conversation reset.
              }
            })();
          }
        }

        void archiveSession(previousSessionId, { includeOpenedSessions: false }).catch(() => {});

        if (options?.onCreated) {
          options.onCreated(bot.id);
        } else if (options?.workspaceSlug) {
          void navigate({
            to: '/$workspaceName/bots/$botId',
            params: { workspaceName: options.workspaceSlug, botId: bot.id },
          });
        }
        return created.sessionId;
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
    [
      allExecutorConfigs,
      archiveSession,
      createSession,
      creating,
      markSessionRead,
      navigate,
      runtime,
      schedules.rows,
      store,
      t,
      upsertBot,
      userId,
    ]
  );

  return { resetBotConversation, creating };
}
