import {
  buildSessionTurnInputConfig,
  type BotReplyRef,
  type MachineId,
  type McpServerId,
  type MessageQueueItemInput,
  type SessionConversationConfig,
  type SessionId,
  type SessionInputBlock,
  type SessionTurnInputConfig,
} from '@lody/shared';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { v4 as uuidv4 } from 'uuid';
import { queueTask } from '@/components/sessions/message-queue/queue-task';
import type { AcpConfigOptionValue } from '@/components/shared/acp-selector-options';
import { useLatestRef } from '@/hooks/use-latest-ref';
import type { SessionActions } from '@/hooks/use-session-actions';
import type { PushMessageQueueInput, UseSessionDocResult } from '@/hooks/use-session-doc';
import type { SessionTurnAgentRoleSelection } from '@/lib/composer-agent-roles';
import type { SessionTurnAgentOverride, TurnSendAgentPlan } from '@/lib/session-agent-switch';
import {
  buildDraftUserHistoryEntry,
  ownDisplayName,
  type SessionAttachmentDraft,
} from '@/lib/session-attachment-draft';
import { e2eeSendErrorKey, type HistorySendDelivery } from '@/lib/session-send-delivery';
import { toast } from '@/lib/toast';

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Optional prompt and mention metadata derived from input blocks for a single turn. */
export interface SessionTurnInputExtras {
  prompt?: string;
  issuePRMentions?: Parameters<typeof buildSessionTurnInputConfig>[0]['issuePRMentions'];
}

/** Per-turn overrides when freezing a session turn's input configuration. */
export interface BuildSessionTurnInputConfigOptions {
  modeIdOverride?: string | null;
  modelIdOverride?: string | null;
  configOptionValuesOverride?: Record<string, AcpConfigOptionValue>;
  agentConfigOverride?: SessionTurnAgentOverride;
  agentRole?: SessionTurnAgentRoleSelection;
  mcpServerIds?: readonly McpServerId[];
  replyTo?: BotReplyRef;
}

/** Options for writing a user turn into history and delivering it to the agent. */
export interface EnqueueSessionInputBlocksOptions extends BuildSessionTurnInputConfigOptions {
  delivery: HistorySendDelivery;
  userTurnId?: string;
  attachments?: SessionAttachmentDraft[];
}

/** Options for appending a user turn to the session message queue. */
export interface QueueSessionInputBlocksOptions extends BuildSessionTurnInputConfigOptions {
  attachments?: SessionAttachmentDraft[];
}

/** Optional lifecycle hooks for surface-specific logging, telemetry, or interrupt flags. */
export interface SessionSendPipelineObserver {
  onInterruptStart?: () => void;
  onInterruptSuccess?: (interruptTurnId: string, userTurnId: string) => void;
  onInterruptError?: (interruptTurnId: string, userTurnId: string, error: unknown) => void;
  onDispatchError?: (error: unknown) => void;
  onGuideResult?: (userTurnId: string, applied: boolean) => void;
  onGuideError?: (error: unknown) => void;
  onEnqueueError?: (route: 'direct_dispatch' | 'queue', error: unknown) => void;
}

/** Inputs for {@link useSessionSendPipeline}. */
export interface UseSessionSendPipelineOptions {
  sessionId: SessionId;
  machineId: MachineId;
  project: PushMessageQueueInput['project'];
  senderUserId: string;
  currentUser: { id: string; name: string } | null | undefined;
  selectedModeId: string | null;
  selectedModelId: string | null;
  configOptionValues: Record<string, AcpConfigOptionValue>;
  conversationMemory: SessionConversationConfig['memory'];
  selectedMcpServerIds: readonly McpServerId[];
  prepareTurnSend: (override?: SessionTurnAgentOverride) => TurnSendAgentPlan;
  captureRunConfigForSend: (
    sent: Pick<SessionTurnInputConfig, 'modeId' | 'modelId' | 'configOptionValues'>
  ) => (() => void) | undefined;
  addSessionHistory: UseSessionDocResult['addHistory'];
  pushMessageQueue: UseSessionDocResult['pushMessageQueue'];
  waitUntilSynced: UseSessionDocResult['waitUntilSynced'];
  touchSessionActivity: SessionActions['touchSessionActivity'];
  requestSessionCancel: SessionActions['requestSessionCancel'];
  requestSessionDispatch: SessionActions['requestSessionDispatch'];
  requestSessionSteer: SessionActions['requestSessionSteer'];
  onAnchorMessage: (userTurnId: string) => void;
  onClearDispatching: (releaseInFlightLock: boolean) => void;
  beforeEnqueue?: () => boolean;
  resolveTurnExtras?: (inputBlocks: SessionInputBlock[]) => SessionTurnInputExtras;
  onTurnAccepted?: () => void;
  observer?: SessionSendPipelineObserver;
}

/**
 * Shared turn-config builder, history/queue submission pipeline, and CRDT
 * sync-tracking state used by session and Bot conversation surfaces.
 */
export function useSessionSendPipeline({
  sessionId,
  machineId,
  project,
  senderUserId,
  currentUser,
  selectedModeId,
  selectedModelId,
  configOptionValues,
  conversationMemory,
  selectedMcpServerIds,
  prepareTurnSend,
  captureRunConfigForSend,
  addSessionHistory,
  pushMessageQueue,
  waitUntilSynced,
  touchSessionActivity,
  requestSessionCancel,
  requestSessionDispatch,
  requestSessionSteer,
  onAnchorMessage,
  onClearDispatching,
  beforeEnqueue,
  resolveTurnExtras,
  onTurnAccepted,
  observer,
}: UseSessionSendPipelineOptions) {
  const { t } = useTranslation();
  const [sendingMessageIds, setSendingMessageIds] = useState<ReadonlySet<string>>(() => new Set());

  const onAnchorMessageRef = useLatestRef(onAnchorMessage);
  const onClearDispatchingRef = useLatestRef(onClearDispatching);
  const beforeEnqueueRef = useLatestRef(beforeEnqueue);
  const resolveTurnExtrasRef = useLatestRef(resolveTurnExtras);
  const onTurnAcceptedRef = useLatestRef(onTurnAccepted);
  const observerRef = useLatestRef(observer);

  useEffect(() => {
    setSendingMessageIds(new Set());
  }, [sessionId]);

  const trackMessageSend = useCallback(
    (messageId: string) => {
      setSendingMessageIds((prev) => new Set(prev).add(messageId));
      const clear = () => {
        setSendingMessageIds((prev) => {
          if (!prev.has(messageId)) return prev;
          const next = new Set(prev);
          next.delete(messageId);
          return next;
        });
      };
      waitUntilSynced().then(clear, clear);
    },
    [waitUntilSynced]
  );

  const buildTurnInputConfig = useCallback(
    (inputBlocks: SessionInputBlock[], options?: BuildSessionTurnInputConfigOptions) => {
      const turnModeId =
        options?.modeIdOverride !== undefined ? options.modeIdOverride : selectedModeId;
      const turnModelId =
        options?.modelIdOverride !== undefined ? options.modelIdOverride : selectedModelId;
      const turnConfigOptionValues = options?.configOptionValuesOverride ?? configOptionValues;
      const extras = resolveTurnExtrasRef.current?.(inputBlocks);
      const turnPlan = prepareTurnSend(options?.agentConfigOverride);
      const mcpIds = [...(options?.mcpServerIds ?? selectedMcpServerIds)];
      const inputConfig = buildSessionTurnInputConfig({
        inputBlocks,
        ...(extras?.prompt !== undefined ? { prompt: extras.prompt } : {}),
        ...(turnPlan.fields.agentConfigId ? { agentConfigId: turnPlan.fields.agentConfigId } : {}),
        cliType: turnPlan.fields.cliType,
        agentType: turnPlan.fields.agentType,
        modeId: turnModeId,
        modelId: turnModelId,
        configOptionValues: turnConfigOptionValues,
        ...(extras?.issuePRMentions !== undefined
          ? { issuePRMentions: extras.issuePRMentions }
          : {}),
        ...(options?.replyTo ? { replyTo: options.replyTo } : {}),
        mcpServerIds: mcpIds,
        agentRoleId:
          options?.agentRole?.agentRoleId ?? (options?.agentRole === null ? null : undefined),
        agentRoleRevision: options?.agentRole?.agentRoleRevision,
        memory: options?.agentRole === undefined ? conversationMemory : options.agentRole?.memory,
        agentRoleSnapshot: options?.agentRole?.agentRoleSnapshot,
        resume: turnPlan.fields.resume,
      });
      const runConfigOnAccepted =
        turnPlan.kind === 'composer-turn' ? captureRunConfigForSend(inputConfig) : undefined;
      const acceptedCallback = onTurnAcceptedRef.current;
      const onAccepted =
        turnPlan.kind === 'composer-turn' || acceptedCallback
          ? () => {
              if (turnPlan.kind === 'composer-turn') {
                runConfigOnAccepted?.();
                turnPlan.onAccepted();
              }
              acceptedCallback?.();
            }
          : undefined;
      const queuedInputConfig: MessageQueueItemInput['acpSessionConfig'] = {
        prompt: inputConfig.prompt,
        inputBlocks,
        ...(inputConfig.agentConfigId ? { agentConfigId: inputConfig.agentConfigId } : {}),
        cliType: inputConfig.cliType,
        agentType: inputConfig.agentType,
        modeId: inputConfig.modeId ?? undefined,
        modelId: inputConfig.modelId ?? undefined,
        configOptionValues: inputConfig.configOptionValues ?? undefined,
        ...(inputConfig.issuePRMentions !== undefined
          ? { issuePRMentions: inputConfig.issuePRMentions ?? undefined }
          : {}),
        mcpServerIds: mcpIds,
        agentRoleId: inputConfig.agentRoleId,
        agentRoleRevision: inputConfig.agentRoleRevision,
        memory: inputConfig.memory,
        agentRoleSnapshot: inputConfig.agentRoleSnapshot,
        resume: inputConfig.resume ?? undefined,
        ...(inputConfig.replyTo ? { replyTo: inputConfig.replyTo } : {}),
        chainDepth: 0,
      };
      return { inputConfig, queuedInputConfig, onAccepted };
    },
    [
      captureRunConfigForSend,
      configOptionValues,
      conversationMemory,
      onTurnAcceptedRef,
      prepareTurnSend,
      resolveTurnExtrasRef,
      selectedMcpServerIds,
      selectedModeId,
      selectedModelId,
    ]
  );

  const enqueueInputBlocks = useCallback(
    async (
      inputBlocks: SessionInputBlock[],
      options: EnqueueSessionInputBlocksOptions
    ): Promise<boolean> => {
      const currentObserver = observerRef.current;
      const clearDispatching = onClearDispatchingRef.current;
      const anchorMessage = onAnchorMessageRef.current;
      try {
        const { delivery } = options;
        const { inputConfig, onAccepted } = buildTurnInputConfig(inputBlocks, options);
        const pendingHistoryEntry = buildDraftUserHistoryEntry(
          {
            userId: senderUserId,
            userName: ownDisplayName(currentUser, senderUserId),
            inputBlocks,
            timestamp: new Date().toISOString(),
            inputConfig,
            status: delivery.kind === 'guide' ? 'pending_apply' : 'pending',
          },
          options.attachments
        );
        if (!pendingHistoryEntry) return false;
        if (beforeEnqueueRef.current && !beforeEnqueueRef.current()) return false;

        const { entry: historyEntry, accepted } = await addSessionHistory(
          options.userTurnId !== undefined
            ? { ...pendingHistoryEntry, id: options.userTurnId }
            : pendingHistoryEntry,
          {
            delivery,
            attachments: options.attachments,
            onAccepted,
          }
        );
        const userTurnId = historyEntry.id;
        touchSessionActivity(sessionId).catch((err: unknown) => {
          console.warn('Failed to update session lastMessageAt/lastReadAt', err);
        });
        // Pending rows track their own acceptance. Syncing here would only
        // confirm the history that preceded the local input.
        if (accepted !== 'pending') trackMessageSend(userTurnId);

        if (delivery.kind === 'dispatch' && accepted !== 'pending') {
          if (delivery.interruptTurnId) {
            clearDispatching(false);
            currentObserver?.onInterruptStart?.();
            try {
              await requestSessionCancel(sessionId, delivery.interruptTurnId, {
                interrupt: true,
              });
              currentObserver?.onInterruptSuccess?.(delivery.interruptTurnId, userTurnId);
            } catch (error) {
              currentObserver?.onInterruptError?.(delivery.interruptTurnId, userTurnId, error);
              toast.error(t('sessions.interruptFailed', 'Failed to interrupt current task'), {
                description: getErrorMessage(error),
              });
            }
          }
          void requestSessionDispatch(sessionId, userTurnId, {
            inputConfig,
            machineId,
          }).catch((err: unknown) => {
            currentObserver?.onDispatchError?.(err);
            clearDispatching(true);
            const sendErrorKey = e2eeSendErrorKey(err);
            toast.error(t('sessions.sendError'), {
              description: sendErrorKey ? t(sendErrorKey) : getErrorMessage(err),
            });
          });
        } else if (delivery.kind === 'guide' && accepted !== 'pending') {
          void requestSessionSteer(sessionId, delivery.expectedTurnId, userTurnId, {
            machineId,
          })
            .then((applied) => {
              currentObserver?.onGuideResult?.(userTurnId, applied);
            })
            .catch((error: unknown) => {
              currentObserver?.onGuideError?.(error);
              const sendErrorKey = e2eeSendErrorKey(error);
              toast.error(t('sessions.sendError'), {
                description: sendErrorKey ? t(sendErrorKey) : getErrorMessage(error),
              });
            });
        }

        if (delivery.kind !== 'guide') {
          anchorMessage(userTurnId);
        }
        return true;
      } catch (err) {
        currentObserver?.onEnqueueError?.('direct_dispatch', err);
        const sendErrorKey = e2eeSendErrorKey(err);
        toast.error(t('sessions.sendError'), {
          description: sendErrorKey ? t(sendErrorKey) : getErrorMessage(err),
        });
        return false;
      }
    },
    [
      addSessionHistory,
      beforeEnqueueRef,
      buildTurnInputConfig,
      currentUser,
      machineId,
      observerRef,
      onAnchorMessageRef,
      onClearDispatchingRef,
      requestSessionCancel,
      requestSessionDispatch,
      requestSessionSteer,
      senderUserId,
      sessionId,
      t,
      touchSessionActivity,
      trackMessageSend,
    ]
  );

  const queueInputBlocks = useCallback(
    async (
      inputBlocks: SessionInputBlock[],
      options?: QueueSessionInputBlocksOptions
    ): Promise<boolean> => {
      const currentObserver = observerRef.current;
      try {
        if (beforeEnqueueRef.current && !beforeEnqueueRef.current()) return false;
        const { queuedInputConfig, onAccepted } = buildTurnInputConfig(inputBlocks, options);
        const userTurnId = uuidv4();
        await pushMessageQueue(
          {
            task: queueTask(inputBlocks, options?.attachments),
            project,
            userId: senderUserId,
            userName: ownDisplayName(currentUser, senderUserId),
            userTurnId,
            acpSessionConfig: queuedInputConfig,
            attachments: options?.attachments,
          },
          { onAccepted }
        );
        return true;
      } catch (err) {
        currentObserver?.onEnqueueError?.('queue', err);
        const sendErrorKey = e2eeSendErrorKey(err);
        toast.error(t('sessions.queueError', 'Failed to queue message'), {
          description: sendErrorKey ? t(sendErrorKey) : getErrorMessage(err),
        });
        return false;
      }
    },
    [
      beforeEnqueueRef,
      buildTurnInputConfig,
      currentUser,
      observerRef,
      project,
      pushMessageQueue,
      senderUserId,
      t,
    ]
  );

  return {
    sendingMessageIds,
    trackMessageSend,
    buildTurnInputConfig,
    enqueueInputBlocks,
    queueInputBlocks,
  };
}
