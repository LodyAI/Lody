import * as stylex from '@stylexjs/stylex';
import {
  BOT_CLIENT_COMMANDS,
  normalizeSessionInputBlocks,
  resolveActiveAssistantTurnId,
  toBotProfile,
  type BotActionSpec,
  type BotReplyRef,
  type SessionHistory,
  type SessionHistoryParsed,
  type SessionId,
  type SessionMeta,
  type SessionPullRequestView,
  type WorkspaceBot,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { queuedMessageBehaviorAtom, steerForceInterruptAtom, userAtom } from '@/atoms';
import { sessionLivePresenceAtomFamily } from '@/atoms/presence';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { BotConversationProvider, useBotConversation } from '@/components/bot/bot-conversation';
import { formatTaskNumber, isSafeExternalUrl } from '@/components/bot/bot-task-board-model';
import { usePendingBotDecisions } from '@/components/bot/use-pending-bot-decisions';
import { resolveSessionMessageSubmitRoute } from '@/components/sessions/session-message-submit-route';
import { useConversationTail, useConversationVersion } from '@/hooks/use-conversation-view';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useSessionMcpSelection } from '@/hooks/use-session-mcp-selection';
import { useSessionRunConfig } from '@/hooks/use-session-run-config';
import { useSessionSendPipeline } from '@/hooks/use-session-send-pipeline';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { openExternalUrl } from '@/lib/native-browser';
import { isSyncingRoomSyncState } from '@/lib/room-sync-state';
import {
  resolveUnstartedTrailingDispatchAtMs,
  UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS,
} from '@/lib/session-dispatch-state';
import { ActiveBotDecisionDetailView } from './bot-decision-detail-view';
import { firstMarkdownLine } from './shared';

const NARROW = '@media (max-width: 599px), (max-height: 479px)';
const noopVoid = () => {};

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  switcherBar: {
    flexShrink: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[2],
    paddingInline: { default: space[6], [NARROW]: space[3] },
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
  },
  switcherTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  switcherControls: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  statusState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    paddingBlock: space[8],
    paddingInline: { default: space[6], [NARROW]: space[4] },
    textAlign: 'center',
  },
  statusText: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    maxWidth: 400,
  },
  statusActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
  },
});

function OffscreenBotDecisionBody({
  session,
  sessionHistory,
  sessionDocReady,
  isSyncing,
  loadError,
  pendingDecisionAt,
  prefill,
  onOpenBot,
  onDone,
}: {
  session: SessionMeta;
  sessionHistory: readonly (SessionHistory | SessionHistoryParsed)[];
  sessionDocReady: boolean;
  isSyncing: boolean;
  loadError: boolean;
  pendingDecisionAt: number;
  prefill: { readonly id: number; readonly text: string } | null;
  onOpenBot: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const coordinator = useBotConversation();
  const { markSessionRead } = useSessionActions();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [markingRead, setMarkingRead] = useState(false);
  const [didAct, setDidAct] = useState(false);
  const markedReadRef = useRef(false);

  const pendingDecisions = usePendingBotDecisions({
    enabled: sessionDocReady,
    sessionId: session.id,
    history: sessionHistory,
  });

  const readTargetAt = Math.max(session.lastMessageAt ?? 0, pendingDecisionAt);

  const markBotDecisionRead = useCallback(async () => {
    if (markedReadRef.current) return;
    markedReadRef.current = true;
    await markSessionRead(session.id, readTargetAt);
  }, [markSessionRead, readTargetAt, session.id]);

  useEffect(() => {
    if (didAct && sessionDocReady && pendingDecisions.length === 0) {
      void markBotDecisionRead().catch(() => {});
      onDone();
    }
  }, [didAct, markBotDecisionRead, onDone, pendingDecisions.length, sessionDocReady]);

  if (didAct && sessionDocReady && pendingDecisions.length === 0) {
    return null;
  }

  if (loadError) {
    return (
      <div {...stylex.props(styles.statusState)}>
        <span {...stylex.props(styles.statusText)}>
          {t('inbox.detail.loadFailed', 'Could not load details right now.')}
        </span>
        <div {...stylex.props(styles.statusActions)}>
          <Button size="small" variant="secondary" onClick={onOpenBot}>
            {t('inbox.openConversation', 'Open conversation')}
          </Button>
        </div>
      </div>
    );
  }

  if (!sessionDocReady || (!didAct && isSyncing && pendingDecisions.length === 0)) {
    return (
      <div {...stylex.props(styles.statusState)}>
        <Spinner size="small" label={t('common.loading', 'Loading...')} />
        <span {...stylex.props(styles.statusText)}>{t('common.loading', 'Loading...')}</span>
      </div>
    );
  }

  if (pendingDecisions.length === 0) {
    const handleMarkRead = () => {
      if (markingRead) return;
      setMarkingRead(true);
      void markBotDecisionRead()
        .catch(() => {})
        .finally(() => {
          setMarkingRead(false);
          onDone();
        });
    };
    return (
      <div {...stylex.props(styles.statusState)}>
        <span {...stylex.props(styles.statusText)}>
          {t('inbox.detail.resolved', 'Already handled or no longer waiting for you.')}
        </span>
        <div {...stylex.props(styles.statusActions)}>
          <Button size="small" variant="secondary" disabled={markingRead} onClick={handleMarkRead}>
            {t('inbox.session.markRead', 'Mark read')}
          </Button>
          <Button size="small" variant="ghost" onClick={onOpenBot}>
            {t('inbox.openConversation', 'Open conversation')}
          </Button>
        </div>
      </div>
    );
  }

  const foundIndex = selectedKey ? pendingDecisions.findIndex((d) => d.key === selectedKey) : -1;
  const activeIndex = foundIndex >= 0 ? foundIndex : 0;
  const activeDecision = pendingDecisions[activeIndex]!;
  const linkedTask = activeDecision.card.linkedTasks[0];
  const taskNum = linkedTask ? formatTaskNumber(linkedTask.taskNumber) : null;
  const taskTitle =
    linkedTask?.workItemTitle?.trim() ||
    linkedTask?.session?.title?.trim() ||
    firstMarkdownLine(activeDecision.bubbleBody, 80) ||
    activeDecision.card.title;
  const activeLabel = taskNum ? `${taskNum} ${taskTitle}` : taskTitle;

  const isPrefillIntent = (action: BotActionSpec) =>
    (action.intent.kind === 'bot_prompt' || action.intent.kind === 'session_dispatch') &&
    action.intent.mode === 'prefill';

  const isPanelOpenIntent = (action: BotActionSpec) =>
    action.intent.kind === 'client_command' &&
    action.intent.command === BOT_CLIENT_COMMANDS.panelOpen;

  return (
    <div {...stylex.props(styles.root)}>
      {pendingDecisions.length > 1 ? (
        <div {...stylex.props(styles.switcherBar)}>
          <span {...stylex.props(styles.switcherTitle)}>{activeLabel}</span>
          <div {...stylex.props(styles.switcherControls)}>
            <span>
              {activeIndex + 1} / {pendingDecisions.length}
            </span>
            <Button
              icon
              size="mini"
              variant="ghost"
              onClick={() => {
                const next = (activeIndex - 1 + pendingDecisions.length) % pendingDecisions.length;
                setSelectedKey(pendingDecisions[next]?.key ?? null);
              }}
              title={t('bot.needsYouIsland.prev', 'Previous')}
              aria-label={t('bot.needsYouIsland.prev', 'Previous')}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </Button>
            <Button
              icon
              size="mini"
              variant="ghost"
              onClick={() => {
                const next = (activeIndex + 1) % pendingDecisions.length;
                setSelectedKey(pendingDecisions[next]?.key ?? null);
              }}
              title={t('bot.needsYouIsland.next', 'Next')}
              aria-label={t('bot.needsYouIsland.next', 'Next')}
            >
              <ChevronRight size={14} aria-hidden="true" />
            </Button>
          </div>
        </div>
      ) : null}

      <ActiveBotDecisionDetailView
        item={activeDecision}
        preserveDraftsByKey
        prefill={prefill}
        onSelectAction={
          coordinator?.onExecuteBubbleAction
            ? async (action) => {
                await coordinator.onExecuteBubbleAction!({
                  turnId: activeDecision.turnId,
                  bubbleId: activeDecision.bubbleId,
                  bubbleBody: activeDecision.bubbleBody,
                  bubbleReplyTo: activeDecision.bubbleReplyTo,
                  cardKind: activeDecision.card.kind,
                  action,
                });
                if (!isPrefillIntent(action) && !isPanelOpenIntent(action)) {
                  setDidAct(true);
                }
              }
            : undefined
        }
        onDismiss={
          coordinator?.onDismissBubbleCard
            ? async () => {
                await coordinator.onDismissBubbleCard!({
                  turnId: activeDecision.turnId,
                  bubbleId: activeDecision.bubbleId,
                });
                setDidAct(true);
              }
            : undefined
        }
        onSubmitFeedback={
          coordinator?.onSubmitCardFeedback
            ? async (feedback) => {
                const ok = Boolean(
                  await coordinator.onSubmitCardFeedback!({
                    turnId: activeDecision.turnId,
                    bubbleId: activeDecision.bubbleId,
                    cardTitle: activeDecision.card.title,
                    bubbleBody: activeDecision.bubbleBody,
                    bubbleReplyTo: activeDecision.bubbleReplyTo,
                    feedback,
                  })
                );
                if (ok) {
                  setDidAct(true);
                }
                return ok;
              }
            : undefined
        }
        onResolved={noopVoid}
      />
    </div>
  );
}

/**
 * Lazy on-demand detail view for a Bot's pending decision card when the user is
 * on another route, so decisions can be reviewed and resolved without leaving
 * the current page. Acquires the Bot session doc only while mounted.
 */
export function OffscreenBotDecisionDetailView({
  bot,
  session,
  pendingDecisionAt,
  workspaceSlug,
  onOpenBot,
  onDone,
  onClose,
}: {
  bot: WorkspaceBot;
  session: SessionMeta;
  pendingDecisionAt: number;
  workspaceSlug: string;
  onOpenBot: () => void;
  onDone: () => void;
  onClose: () => void;
}) {
  const router = useRouter();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentUser = useAtomValue(userAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const queuedMessageBehavior = useAtomValue(queuedMessageBehaviorAtom);
  const steerForceInterrupt = useAtomValue(steerForceInterruptAtom);
  const liveSessionPresence = useAtomValue(sessionLivePresenceAtomFamily(session.id));
  const ensureCloudMachineAwake = useEnsureCloudMachineAwake();
  const sendingRef = useRef(false);
  const prefillSeqRef = useRef(0);
  const [prefill, setPrefill] = useState<{ readonly id: number; readonly text: string } | null>(
    null
  );

  const {
    doc: sessionDoc,
    history: conversationView,
    addHistory: addSessionHistory,
    pushMessageQueue,
    waitUntilSynced,
    ready: sessionDocReady,
    syncState: sessionDocSyncState,
    loadError,
  } = useSessionDoc(session.id, {
    enabled: true,
    syncEnabled: true,
  });

  const {
    touchSessionActivity,
    requestSessionCancel,
    requestSessionDispatch,
    requestSessionSteer,
    updateSessionMetadata,
  } = useSessionActions();

  const conversationVersion = useConversationVersion(conversationView);
  const { turns: sessionHistory, from: sessionTailFrom } = useConversationTail(conversationView, {
    extendToLastUserTurn: true,
  });

  const {
    agentSwitch,
    captureRunConfigForSend,
    configOptionValues,
    nativeSteerSupport,
    selectedModeId,
    selectedModelId,
    sessionConversationConfig,
  } = useSessionRunConfig({
    session,
    sessionDoc,
    conversationView,
    conversationVersion,
    sessionTailFrom,
    documentReady: sessionDocReady,
    runtime,
    updateSessionMetadata,
  });

  const botProfile = useMemo(() => toBotProfile(bot), [bot]);
  const mcpSelection = useSessionMcpSelection(sessionConversationConfig.mcpServerIds, {
    existingSession: true,
    disabled: session.isArchived === true,
    scopeKey: session.id,
    defaultsTarget: { project: session.project, machineId: session.machineId },
    botDefaultMcpIds: botProfile.mcpServerIds,
  });

  const { enqueueInputBlocks, queueInputBlocks } = useSessionSendPipeline({
    sessionId: session.id,
    machineId: session.machineId,
    project: session.project,
    senderUserId: currentUserId ?? session.userId,
    currentUser,
    selectedModeId,
    selectedModelId,
    configOptionValues,
    conversationMemory: sessionConversationConfig.memory,
    selectedMcpServerIds: mcpSelection.selectedIds,
    prepareTurnSend: agentSwitch.prepareTurnSend,
    captureRunConfigForSend,
    addSessionHistory,
    pushMessageQueue,
    waitUntilSynced,
    touchSessionActivity,
    requestSessionCancel,
    requestSessionDispatch,
    requestSessionSteer,
    onAnchorMessage: noopVoid,
    onClearDispatching: noopVoid,
  });

  const isSessionActive = liveSessionPresence?.status != null;
  const activeAssistantTurnId = useMemo(
    () => resolveActiveAssistantTurnId(sessionHistory),
    [sessionHistory]
  );

  const sendCoordinatorPrompt = useCallback(
    async (prompt: string, replyTo: BotReplyRef): Promise<boolean> => {
      const normalized = normalizeSessionInputBlocks([{ type: 'text', text: prompt }], '');
      if (normalized.length === 0 || !sessionDocReady || session.isArchived === true) {
        return false;
      }
      if (sendingRef.current) return false;
      sendingRef.current = true;
      try {
        const unstartedAt = resolveUnstartedTrailingDispatchAtMs(sessionHistory);
        const hasPendingDispatch =
          unstartedAt !== null &&
          Date.now() - unstartedAt < UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS;
        const submitRoute = resolveSessionMessageSubmitRoute({
          forceDirect: false,
          forceQueue: false,
          invertBehavior: false,
          isPromptBusy: isSessionActive || hasPendingDispatch,
          hasUnfinishedAssistantTurn: activeAssistantTurnId != null,
          queuedMessageBehavior,
          nativeSteerSupport,
          steerForceInterrupt,
        });
        void ensureCloudMachineAwake(session.machineId, { reason: 'send' });

        if (submitRoute.type === 'queue') {
          return await queueInputBlocks(normalized, { replyTo });
        }
        if (submitRoute.type === 'interrupt_and_queue' && activeAssistantTurnId) {
          return await enqueueInputBlocks(normalized, {
            delivery: { kind: 'dispatch', interruptTurnId: activeAssistantTurnId },
            replyTo,
          });
        }
        if (submitRoute.type === 'guide' && activeAssistantTurnId) {
          return await enqueueInputBlocks(normalized, {
            delivery: { kind: 'guide', expectedTurnId: activeAssistantTurnId },
            replyTo,
          });
        }
        return await enqueueInputBlocks(normalized, {
          delivery: { kind: 'dispatch' },
          replyTo,
        });
      } finally {
        sendingRef.current = false;
      }
    },
    [
      activeAssistantTurnId,
      enqueueInputBlocks,
      ensureCloudMachineAwake,
      isSessionActive,
      nativeSteerSupport,
      queueInputBlocks,
      queuedMessageBehavior,
      session.isArchived,
      session.machineId,
      sessionDocReady,
      sessionHistory,
      steerForceInterrupt,
    ]
  );

  const openSession = useCallback(
    (targetSessionId: string) => {
      onClose();
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: targetSessionId },
      });
    },
    [onClose, router, workspaceSlug]
  );

  const openPr = useCallback(
    (targetSessionId: string, pr: SessionPullRequestView) => {
      if (pr.url && isSafeExternalUrl(pr.url)) {
        void openExternalUrl(pr.url);
        return;
      }
      openSession(targetSessionId);
    },
    [openSession]
  );

  const handleOpenExternalLink = useCallback((href: string) => {
    if (isSafeExternalUrl(href)) {
      void openExternalUrl(href);
    }
    return true;
  }, []);

  const handlePrefillCoordinatorPrompt = useCallback((prompt: string) => {
    prefillSeqRef.current += 1;
    setPrefill({ id: prefillSeqRef.current, text: prompt });
  }, []);

  const handlePrefillChildSession = useCallback(
    (childSessionId: SessionId) => {
      openSession(childSessionId);
    },
    [openSession]
  );

  return (
    <BotConversationProvider
      coordinatorSessionId={session.id}
      onOpenTask={openSession}
      onOpenPr={openPr}
      onOpenExternalLink={handleOpenExternalLink}
      onSendCoordinatorPrompt={sendCoordinatorPrompt}
      onPrefillCoordinatorPrompt={handlePrefillCoordinatorPrompt}
      onPrefillChildSession={handlePrefillChildSession}
    >
      <OffscreenBotDecisionBody
        session={session}
        sessionHistory={sessionHistory}
        sessionDocReady={sessionDocReady}
        isSyncing={isSyncingRoomSyncState(sessionDocSyncState)}
        loadError={Boolean(loadError)}
        pendingDecisionAt={pendingDecisionAt}
        prefill={prefill}
        onOpenBot={onOpenBot}
        onDone={onDone}
      />
    </BotConversationProvider>
  );
}
