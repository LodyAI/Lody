import { usePlatformCapability } from '@lody/platform/react';
import {
  BOT_CLIENT_COMMANDS,
  BotTriggerUpsertPayloadSchema,
  buildSessionTurnInputConfig,
  createBotReplyRef,
  getServerNow,
  getSessionRoomId,
  githubFetchPullRequestDetails,
  githubMarkPullRequestReadyForReview,
  githubMergePullRequest,
  githubSetPullRequestState,
  resolveSessionPrimaryPullRequest,
  schedulePolicyTriggerId,
  type BotActionResolution,
  type BotActionSpec,
  type BotCardKind,
  type BotReplyRef,
  type BotTriggerAction,
  type GitHubMergeMethod,
  type MachineId,
  type SessionHistory,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
  type SessionPullRequestView,
  type SessionTurnInputConfig,
} from '@lody/shared';
import { useAtomValue, useStore } from 'jotai';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom } from '@/atoms';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { parseGitHubReferenceUrl } from '@/components/ai-gui/github-reference-link';
import {
  setPreferredPrMergeMethod,
  usePreferredPrMergeMethod,
} from '@/components/sessions/pr-merge-method';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { sendBotInboxAction } from '@/lib/bot-inbox-client';
import {
  isGitHubOperationTokenConnectionLostError,
  withGitHubOperationTokenRetry,
  withGitHubTokenRetry,
} from '@/lib/github-token';
import { openExternalUrl } from '@/lib/native-browser';
import { toast } from '@/lib/toast';
import { sendBotTriggerControl } from './use-bot-connectors';
import {
  BOT_CARD_DISMISSED_ACTION_ID,
  BOT_CUSTOM_FEEDBACK_ACTION_ID,
  createBotActionCommandRegistry,
  findMatchedPr,
  readParamString,
  type BotActionCommandContext,
  type BotActionCommandRegistry,
} from './bot-action-engine';
import { useAcceptBotTasks } from './bot-task-board';
import type { BotTaskBoardRow } from './bot-task-board-model';

export type BotBubbleActionExecutionRequest = {
  readonly inboxCardId?: string;
  readonly turnId: string;
  readonly bubbleId: string;
  readonly bubbleBody: string;
  readonly bubbleReplyTo?: BotReplyRef;
  readonly activeThreadRootId?: string | null;
  readonly cardKind?: BotCardKind;
  readonly action: BotActionSpec;
};

export type BotCardFeedbackRequest = {
  readonly inboxCardId?: string;
  readonly turnId: string;
  readonly bubbleId: string;
  readonly cardTitle: string;
  readonly bubbleBody?: string;
  readonly bubbleReplyTo?: BotReplyRef;
  readonly activeThreadRootId?: string | null;
  readonly feedback: string;
};

export type BotCardDismissRequest = {
  readonly inboxCardId?: string;
  readonly turnId: string;
  readonly bubbleId: string;
};

export async function dispatchTextToChildSession(options: {
  sessionId: SessionId;
  targetMeta: Pick<SessionMeta, 'cliType' | 'agentType' | 'acpSessionId' | 'machineId'>;
  userId: string;
  prompt: string;
  appendHistory: (entry: Omit<SessionHistoryInput, 'id'>) => Promise<SessionHistory>;
  touchSessionActivity: (sessionId: SessionId) => Promise<unknown>;
  requestSessionDispatch: (
    sessionId: SessionId,
    userTurnId: string,
    options: {
      entry: SessionHistory;
      inputConfig: SessionTurnInputConfig;
      machineId?: MachineId | null;
      receiptPersisted: true;
    }
  ) => Promise<void>;
}): Promise<SessionHistory> {
  const {
    sessionId,
    targetMeta,
    userId,
    prompt,
    appendHistory,
    touchSessionActivity,
    requestSessionDispatch,
  } = options;
  const inputConfig = buildSessionTurnInputConfig({
    prompt,
    inputBlocks: [{ type: 'text', text: prompt }],
    cliType: targetMeta.cliType,
    agentType: targetMeta.agentType,
    ...(targetMeta.acpSessionId ? { resume: targetMeta.acpSessionId } : {}),
  });
  const entry = await appendHistory({
    role: 'user',
    userId,
    timestamp: new Date(getServerNow()).toISOString(),
    status: 'pending',
    read: false,
    finished: true,
    items: [{ type: 'text', text: prompt }],
    fileDiff: [],
    inputConfig,
  });
  void touchSessionActivity(sessionId).catch(() => {});
  await requestSessionDispatch(sessionId, entry.id, {
    entry,
    inputConfig,
    machineId: targetMeta.machineId,
    receiptPersisted: true,
  });
  return entry;
}

function readMergeMethod(
  params: Record<string, unknown> | undefined,
  fallback: GitHubMergeMethod
): GitHubMergeMethod {
  const raw = readParamString(params, 'method');
  if (raw === 'squash' || raw === 'merge' || raw === 'rebase') return raw;
  return fallback;
}

export function useBotActionExecutor(options: {
  coordinatorSessionId: SessionId;
  tasks: ReadonlyMap<string, BotTaskBoardRow>;
  onOpenTask: (sessionId: string) => void;
  onOpenPr: (sessionId: string, pr: SessionPullRequestView) => void;
  onOpenExternalLink?: (href: string, label?: string) => boolean;
  onSendCoordinatorPrompt: (prompt: string, replyTo: BotReplyRef) => Promise<boolean>;
  onPrefillCoordinatorPrompt: (
    prompt: string,
    replyTo: BotReplyRef,
    activeThreadRootId?: string | null
  ) => void;
  onPrefillChildSession: (sessionId: SessionId, prompt: string) => void;
}): {
  executeBubbleAction: (req: BotBubbleActionExecutionRequest) => Promise<void>;
  submitCardFeedback: (req: BotCardFeedbackRequest) => Promise<boolean>;
  dismissCard: (req: BotCardDismissRequest) => Promise<void>;
  supportedCommands: ReadonlySet<string>;
  preferredMergeMethod: GitHubMergeMethod;
} {
  const {
    coordinatorSessionId,
    tasks,
    onOpenTask,
    onOpenPr,
    onOpenExternalLink,
    onSendCoordinatorPrompt,
    onPrefillCoordinatorPrompt,
    onPrefillChildSession,
  } = options;

  const { t } = useTranslation();
  const store = useStore();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const hasHostedGitHub = usePlatformCapability('githubIntegration');
  const preferredMergeMethod = usePreferredPrMergeMethod();
  const acceptTasks = useAcceptBotTasks();
  const { addSessionHistory, requestSessionDispatch, touchSessionActivity } = useSessionActions();

  const persistActionResolution = useCallback(
    async (
      turnId: string,
      bubbleId: string,
      actionId: string,
      resolution: BotActionResolution,
      inboxCardId?: string
    ) => {
      if (inboxCardId) {
        if (!runtime || !currentWorkspaceId) return;
        const meta = store.get(sessionMetaAtomFamily(getSessionRoomId(coordinatorSessionId))) as
          | SessionMeta
          | undefined;
        if (!meta?.machineId) throw new Error('Bot session machine is unavailable');
        const action =
          actionId === BOT_CARD_DISMISSED_ACTION_ID
            ? { kind: 'dismiss' as const, cardId: inboxCardId }
            : actionId === BOT_CUSTOM_FEEDBACK_ACTION_ID
              ? {
                  kind: 'resolve' as const,
                  cardId: inboxCardId,
                  notifyAgent: false,
                  ...(resolution.summary ? { note: resolution.summary } : {}),
                }
              : {
                  kind: 'resolve' as const,
                  cardId: inboxCardId,
                  optionId: actionId,
                  notifyAgent: false,
                  ...(resolution.summary ? { note: resolution.summary } : {}),
                };
        const settled = await sendBotInboxAction({
          machineId: meta.machineId,
          workspaceId: currentWorkspaceId,
          sessionId: coordinatorSessionId,
          action,
        });
        if (!settled.ok) {
          throw new Error(settled.error ?? 'Failed to settle Bot Inbox card');
        }
        return;
      }
      if (!runtime) return;
      await runtime.sendResources.withSessionStore(coordinatorSessionId, async (sessionStore) => {
        await sessionStore.sessionData.commands.applyHistoryAction({
          kind: 'bot-action-resolved',
          turnId,
          bubbleId,
          actionId,
          resolution,
        });
      });
    },
    [coordinatorSessionId, currentWorkspaceId, runtime, store]
  );

  const dispatchCoordinatorTriggerAction = useCallback(
    async (
      targetSessionId: SessionId,
      action: BotTriggerAction,
      fallbackError: string
    ): Promise<void> => {
      const coordinatorMeta = store.get(sessionMetaAtomFamily(getSessionRoomId(targetSessionId))) as
        | SessionMeta
        | undefined;
      const machineId = coordinatorMeta?.machineId;
      if (!currentWorkspaceId || !machineId) {
        toast.error(t('bot.triggers.daemonUnavailable', 'Local daemon unavailable'));
        throw new Error('Coordinator machine unavailable');
      }
      const reply = await sendBotTriggerControl({
        runtime: store.get(activeWorkspaceRuntimeAtom),
        machineId: machineId as MachineId,
        sessionId: targetSessionId,
        action,
      });
      if (!reply.ok) {
        const message = reply.error ?? fallbackError;
        toast.error(t('bot.triggers.saveError', 'Failed to save trigger'), {
          description: message,
        });
        throw new Error(message);
      }
    },
    [currentWorkspaceId, store, t]
  );

  const resolvePrTarget = useCallback(
    (params: Record<string, unknown> | undefined, ctx: BotActionCommandContext) => {
      const sid = readParamString(params, 'sessionId');
      const explicitUrl = readParamString(params, 'prUrl') ?? readParamString(params, 'url');
      const task = sid ? ctx.tasks.get(sid) : undefined;
      const meta = sid
        ? (store.get(sessionMetaAtomFamily(getSessionRoomId(sid as SessionId))) as
            | SessionMeta
            | undefined)
        : undefined;
      const matchedTaskPr = findMatchedPr(task, explicitUrl);
      const prView = matchedTaskPr ?? task?.pullRequest ?? resolveSessionPrimaryPullRequest(meta);
      const url = explicitUrl ?? prView?.url ?? '';
      const parsed = url ? parseGitHubReferenceUrl(url) : null;
      const repoFullName =
        prView?.repoFullName?.trim() || (parsed ? `${parsed.owner}/${parsed.repo}` : '');
      const prNumber = prView?.number ?? (parsed?.kind === 'pull' ? parsed.number : null);
      return {
        sessionId: sid,
        prView,
        url,
        repoFullName,
        prNumber,
      };
    },
    [store]
  );

  const commandRegistry = useMemo<BotActionCommandRegistry>(() => {
    const registry = createBotActionCommandRegistry({
      [BOT_CLIENT_COMMANDS.taskAccept]: (params, ctx) => {
        const sid = readParamString(params, 'sessionId');
        const rawList = Array.isArray(params?.sessionIds)
          ? params.sessionIds.filter(
              (v): v is string => typeof v === 'string' && v.trim().length > 0
            )
          : sid
            ? [sid]
            : [];
        const expanded: string[] = [];
        for (const id of rawList) {
          const task = ctx.tasks.get(id);
          if (task?.members && task.members.length > 0) {
            for (const member of task.members) {
              expanded.push(member.session.id);
            }
          } else {
            expanded.push(id);
          }
        }
        if (expanded.length > 0) {
          acceptTasks(expanded);
        }
        return { persistResolution: true, summary: t('bot.board.accepted', 'Accepted') };
      },

      [BOT_CLIENT_COMMANDS.panelOpen]: (params, ctx) => {
        const target = readParamString(params, 'target') ?? 'session';
        const sid = readParamString(params, 'sessionId');
        const url = readParamString(params, 'url');
        const label = readParamString(params, 'label');
        if (target === 'pr') {
          const resolved = resolvePrTarget(params, ctx);
          if (resolved.sessionId && resolved.prView) {
            onOpenPr(resolved.sessionId, resolved.prView);
            return;
          }
          if (resolved.url) {
            if (!onOpenExternalLink?.(resolved.url, label)) {
              void openExternalUrl(resolved.url);
            }
            return;
          }
        }
        if (target === 'url' && url) {
          if (!onOpenExternalLink?.(url, label)) {
            void openExternalUrl(url);
          }
          return;
        }
        if (sid) {
          onOpenTask(sid);
          if (params?.handoff === true || ctx.cardKind === 'handoff') {
            return {
              persistResolution: true,
              summary: t('bot.actions.state.handoffOpened', 'Opened in side panel'),
            };
          }
        }
      },

      [BOT_CLIENT_COMMANDS.githubPrMerge]: async (params, ctx) => {
        const resolved = resolvePrTarget(params, ctx);
        if (
          !hasHostedGitHub ||
          !currentWorkspaceId ||
          !resolved.repoFullName ||
          !resolved.prNumber
        ) {
          if (resolved.sessionId && resolved.prView) {
            onOpenPr(resolved.sessionId, resolved.prView);
            return;
          }
          if (resolved.url) void openExternalUrl(resolved.url);
          return;
        }
        const method = readMergeMethod(params, preferredMergeMethod);
        setPreferredPrMergeMethod(method);
        try {
          const prDetails = await withGitHubTokenRetry(
            currentWorkspaceId,
            resolved.repoFullName,
            (token) =>
              githubFetchPullRequestDetails(token, resolved.repoFullName, resolved.prNumber!, {
                cache: 'reload',
              })
          );
          if (prDetails.stack) {
            if (resolved.url) void openExternalUrl(resolved.url);
            return;
          }
          const expectedHeadSha = readParamString(params, 'headSha');
          if (expectedHeadSha && prDetails.headSha !== expectedHeadSha) {
            throw new Error(
              t(
                'bot.actions.error.prHeadChanged',
                'The pull request has new commits since this card was created. Review the latest head before merging.'
              )
            );
          }
          const result = await withGitHubOperationTokenRetry(
            currentWorkspaceId,
            resolved.repoFullName,
            'write',
            (token) =>
              githubMergePullRequest(token, resolved.repoFullName, resolved.prNumber!, {
                method,
                sha: prDetails.headSha,
              })
          );
          if (!result.merged) return;
          return {
            persistResolution: true,
            summary: t('bot.actions.state.prMerged', '{{pr}} merged', {
              pr: `#${resolved.prNumber}`,
            }),
          };
        } catch (err) {
          if (isGitHubOperationTokenConnectionLostError(err)) return;
          const message = err instanceof Error ? err.message : String(err);
          toast.error(t('sessions.prTab.mergeError', 'Failed to merge'), { description: message });
          throw err;
        }
      },

      [BOT_CLIENT_COMMANDS.githubPrReady]: async (params, ctx) => {
        const resolved = resolvePrTarget(params, ctx);
        if (
          !hasHostedGitHub ||
          !currentWorkspaceId ||
          !resolved.repoFullName ||
          !resolved.prNumber
        ) {
          if (resolved.sessionId && resolved.prView) {
            onOpenPr(resolved.sessionId, resolved.prView);
            return;
          }
          if (resolved.url) void openExternalUrl(resolved.url);
          return;
        }
        try {
          const prDetails = await withGitHubTokenRetry(
            currentWorkspaceId,
            resolved.repoFullName,
            (token) =>
              githubFetchPullRequestDetails(token, resolved.repoFullName, resolved.prNumber!, {
                cache: 'reload',
              })
          );
          if (!prDetails.nodeId) return;
          await withGitHubOperationTokenRetry(
            currentWorkspaceId,
            resolved.repoFullName,
            'write',
            (token) => githubMarkPullRequestReadyForReview(token, prDetails.nodeId!)
          );
          return {
            persistResolution: true,
            summary: t('bot.actions.state.ready', 'Ready for review'),
          };
        } catch (err) {
          if (isGitHubOperationTokenConnectionLostError(err)) return;
          const message = err instanceof Error ? err.message : String(err);
          toast.error(
            t('sessions.prTab.readyForReviewError', 'Failed to mark as ready for review'),
            {
              description: message,
            }
          );
          throw err;
        }
      },

      [BOT_CLIENT_COMMANDS.githubPrClose]: async (params, ctx) => {
        const resolved = resolvePrTarget(params, ctx);
        if (
          !hasHostedGitHub ||
          !currentWorkspaceId ||
          !resolved.repoFullName ||
          !resolved.prNumber
        ) {
          if (resolved.url) void openExternalUrl(resolved.url);
          return;
        }
        try {
          await withGitHubOperationTokenRetry(
            currentWorkspaceId,
            resolved.repoFullName,
            'write',
            (token) =>
              githubSetPullRequestState(token, resolved.repoFullName, resolved.prNumber!, 'closed')
          );
          return {
            persistResolution: true,
            summary: t('bot.actions.state.closed', 'Closed'),
          };
        } catch (err) {
          if (isGitHubOperationTokenConnectionLostError(err)) return;
          const message = err instanceof Error ? err.message : String(err);
          toast.error(t('sessions.prTab.closeError', 'Failed to close pull request'), {
            description: message,
          });
          throw err;
        }
      },

      [BOT_CLIENT_COMMANDS.triggerEnable]: async (params, ctx) => {
        const parsed = BotTriggerUpsertPayloadSchema.safeParse(params?.payload);
        if (!parsed.success) {
          toast.error(t('bot.triggers.saveError', 'Failed to save trigger'));
          throw new Error('Invalid trigger proposal payload');
        }
        await dispatchCoordinatorTriggerAction(
          ctx.coordinatorSessionId,
          { kind: 'upsert', payload: parsed.data },
          'Trigger save failed'
        );
        toast.success(
          t('bot.triggers.enabledToast', 'Trigger “{{title}}” enabled', {
            title: parsed.data.title,
          })
        );
        return {
          persistResolution: true,
          summary:
            parsed.data.policy.mode === 'auto_delegate'
              ? t('bot.triggers.state.enabledDelegate', 'Enabled (auto-delegate)')
              : t('bot.triggers.state.enabledNotify', 'Enabled (notify only)'),
        };
      },

      [BOT_CLIENT_COMMANDS.triggerGrantDelegate]: async (params, ctx) => {
        const scheduleId = readParamString(params, 'scheduleId');
        const triggerId =
          readParamString(params, 'triggerId') ??
          (scheduleId ? schedulePolicyTriggerId(scheduleId) : undefined);
        if (!triggerId) {
          throw new Error('Missing triggerId');
        }
        const allowedRoleIds = Array.isArray(params?.allowedRoleIds)
          ? params.allowedRoleIds.filter(
              (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0
            )
          : undefined;
        await dispatchCoordinatorTriggerAction(
          ctx.coordinatorSessionId,
          {
            kind: 'set_policy',
            triggerId,
            ...(scheduleId ? { scheduleId } : {}),
            policy: {
              mode: 'auto_delegate',
              ...(allowedRoleIds?.length ? { allowedRoleIds } : {}),
              maxChildrenPerRun: 2,
            },
          },
          'Failed to update trigger policy'
        );

        const followUpPrompt = readParamString(params, 'prompt');
        if (followUpPrompt) {
          const replyRef = createBotReplyRef({
            target: {
              kind: 'bot_bubble',
              turnId: ctx.turnId,
              bubbleId: ctx.bubbleId,
            },
            existingThreadRootId: ctx.activeThreadRootId ?? ctx.bubbleReplyTo?.threadRootId,
            author: 'bot',
            text: ctx.bubbleBody,
          });
          await onSendCoordinatorPrompt(followUpPrompt, replyRef);
        } else {
          toast.success(
            t('bot.triggers.state.grantedDelegate', 'Auto-delegate enabled for this trigger')
          );
        }
        return {
          persistResolution: true,
          summary: t(
            'bot.triggers.state.grantedDelegate',
            'Auto-delegate enabled for this trigger'
          ),
        };
      },
    });

    return registry;
  }, [
    acceptTasks,
    currentWorkspaceId,
    dispatchCoordinatorTriggerAction,
    hasHostedGitHub,
    onOpenExternalLink,
    onOpenPr,
    onOpenTask,
    onSendCoordinatorPrompt,
    preferredMergeMethod,
    resolvePrTarget,
    store,
    t,
  ]);

  const supportedCommands = useMemo(() => commandRegistry.commands(), [commandRegistry]);

  const executeBubbleAction = useCallback(
    async (req: BotBubbleActionExecutionRequest) => {
      const {
        action,
        inboxCardId,
        turnId,
        bubbleId,
        bubbleBody,
        bubbleReplyTo,
        activeThreadRootId,
        cardKind,
      } = req;
      const { intent } = action;

      if (intent.kind === 'client_command') {
        const result = await commandRegistry.execute(intent.command, intent.params, {
          coordinatorSessionId,
          turnId,
          bubbleId,
          bubbleBody,
          bubbleReplyTo,
          activeThreadRootId,
          cardKind,
          action,
          tasks,
        });
        if (result?.persistResolution) {
          await persistActionResolution(
            turnId,
            bubbleId,
            action.id,
            {
              status: 'executed',
              resolvedAt: getServerNow(),
              ...(result.summary ? { summary: result.summary } : {}),
            },
            inboxCardId
          );
        }
        return;
      }

      if (intent.kind === 'session_dispatch') {
        const targetSessionId = intent.sessionId;
        if (intent.mode === 'prefill') {
          onPrefillChildSession(targetSessionId, intent.prompt);
          return;
        }
        const targetMeta =
          tasks.get(targetSessionId)?.session ??
          (store.get(sessionMetaAtomFamily(getSessionRoomId(targetSessionId))) as
            | SessionMeta
            | undefined);
        const userId = currentUserId ?? targetMeta?.userId;
        if (!targetMeta || !userId) {
          onOpenTask(targetSessionId);
          return;
        }
        let persistedOnAccept = false;
        await dispatchTextToChildSession({
          sessionId: targetSessionId,
          targetMeta,
          userId,
          prompt: intent.prompt,
          appendHistory: (historyEntry) =>
            addSessionHistory(targetSessionId, historyEntry, {
              dispatch: true,
              onAccepted: () => {
                persistedOnAccept = true;
                void persistActionResolution(
                  turnId,
                  bubbleId,
                  action.id,
                  {
                    status: 'executed',
                    resolvedAt: getServerNow(),
                  },
                  inboxCardId
                );
              },
            }),
          touchSessionActivity,
          requestSessionDispatch,
        });
        if (!persistedOnAccept) {
          await persistActionResolution(
            turnId,
            bubbleId,
            action.id,
            {
              status: 'executed',
              resolvedAt: getServerNow(),
            },
            inboxCardId
          );
        }
        return;
      }

      const replyRef = createBotReplyRef({
        target: {
          kind: 'bot_bubble',
          turnId,
          bubbleId,
        },
        existingThreadRootId: activeThreadRootId ?? bubbleReplyTo?.threadRootId,
        author: 'bot',
        text: bubbleBody,
      });

      if (intent.mode === 'prefill') {
        onPrefillCoordinatorPrompt(intent.prompt, replyRef, activeThreadRootId);
        return;
      }

      const sent = await onSendCoordinatorPrompt(intent.prompt, replyRef);
      if (sent) {
        await persistActionResolution(
          turnId,
          bubbleId,
          action.id,
          {
            status: 'executed',
            resolvedAt: getServerNow(),
          },
          inboxCardId
        );
      }
    },
    [
      addSessionHistory,
      commandRegistry,
      coordinatorSessionId,
      currentUserId,
      onOpenTask,
      onPrefillChildSession,
      onPrefillCoordinatorPrompt,
      onSendCoordinatorPrompt,
      persistActionResolution,
      requestSessionDispatch,
      store,
      tasks,
      touchSessionActivity,
    ]
  );

  const submitCardFeedback = useCallback(
    async (req: BotCardFeedbackRequest): Promise<boolean> => {
      const trimmed = req.feedback.trim();
      if (!trimmed) return false;
      const replyRef = createBotReplyRef({
        target: {
          kind: 'bot_bubble',
          turnId: req.turnId,
          bubbleId: req.bubbleId,
        },
        existingThreadRootId: req.activeThreadRootId ?? req.bubbleReplyTo?.threadRootId,
        author: 'bot',
        text: req.bubbleBody?.trim() || req.cardTitle,
      });
      const sent = await onSendCoordinatorPrompt(trimmed, replyRef);
      if (sent) {
        await persistActionResolution(
          req.turnId,
          req.bubbleId,
          BOT_CUSTOM_FEEDBACK_ACTION_ID,
          {
            status: 'executed',
            resolvedAt: getServerNow(),
            summary: trimmed.slice(0, 140),
          },
          req.inboxCardId
        );
      }
      return sent;
    },
    [onSendCoordinatorPrompt, persistActionResolution]
  );

  const dismissCard = useCallback(
    async (req: BotCardDismissRequest): Promise<void> => {
      await persistActionResolution(
        req.turnId,
        req.bubbleId,
        BOT_CARD_DISMISSED_ACTION_ID,
        {
          status: 'dismissed',
          resolvedAt: getServerNow(),
        },
        req.inboxCardId
      );
    },
    [persistActionResolution]
  );

  return {
    executeBubbleAction,
    submitCardFeedback,
    dismissCard,
    supportedCommands,
    preferredMergeMethod,
  };
}
