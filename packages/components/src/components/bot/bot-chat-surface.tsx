import * as stylex from '@stylexjs/stylex';
import {
  buildSessionTurnInputConfig,
  getAcpCapabilityCacheKey,
  normalizeSessionInputBlocks,
  resolveActiveAssistantTurnId,
  resolveSessionAcpRuntimeConfig,
  resolveSessionConversationConfig,
  resolveSessionConversationSourceFence,
  toBotProfile,
  type BotReplyRef,
  type McpServerId,
  type MessageQueueItem,
  type MessageQueueItemInput,
  type SessionId,
  type SessionInputBlock,
  type SessionMeta,
  type SessionStatus,
  type WorkspaceBot,
} from '@lody/shared';
import {
  useBotProfileForSession,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import {
  forwardRef,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { v4 as uuidv4 } from 'uuid';
import {
  conversationFontSizeAtom,
  currentWorkspaceIdAtom,
  queuedMessageBehaviorAtom,
  steerForceInterruptAtom,
  userAtom,
} from '@/atoms';
import { browserOnlineAtom } from '@/atoms/control-connection';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { sessionLivePresenceAtomFamily } from '@/atoms/presence';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { getSessionRunConfigDraftTargetKey } from '@/atoms/session-run-config-drafts';
import { developerModeEnabledAtom } from '@/atoms/settings';
import { ConversationSkeleton } from '@/components/ai-gui/conversation-sync-placeholders';
import { MessageSendStatusContext } from '@/components/ai-gui/message-send-status-context';
import { SessionLinkProvider } from '@/components/ai-gui/session-link-context';
import type { AgentActivityTone, UnreadEntryAnchor } from '@/components/ai-gui/view';
import { reportMcpDefaultsBlocked } from '@/components/chat/mcp-defaults-recovery';
import { useSessionPendingMessages } from '@/components/chat/session-pending-messages';
import { ErrorBoundary } from '@/components/error-boundary';
import {
  FloatingPermissionRequest,
  hasPendingAskUserQuestion,
  hasPendingPermissionRequest,
} from '@/components/sessions/floating-permission-request';
import {
  MessageQueueDisplay,
  resolveNativeSteerSupport,
  useHasPendingQueueRecords,
} from '@/components/sessions/message-queue';
import { queueTask } from '@/components/sessions/message-queue/queue-task';
import { MessageListErrorFallback } from '@/components/sessions/message-list-error-fallback';
import {
  SessionChatInputArea,
  type SessionChatInputAreaHandle,
  type SessionSendMessageOptions,
  type SessionTurnAgentRoleSelection,
} from '@/components/sessions/session-chat-input-area';
import { SessionConversationPage } from '@/components/sessions/session-conversation-page';
import { SessionInfoBar } from '@/components/sessions/session-info-bar';
import { resolveSessionMessageSubmitRoute } from '@/components/sessions/session-message-submit-route';
import { resolveSessionStatusStripState } from '@/components/sessions/session-status-strip';
import { useSessionDocStaleReport } from '@/components/sessions/use-session-doc-stale-report';
import {
  isThoughtLevelSelector,
  type AcpConfigOptionValue,
  type AcpSelectConfigOptionSelector,
} from '@/components/shared/acp-selector-options';
import {
  useAcpSessionConfigSelectionState,
  useResolvedAcpSessionConfigSelection,
} from '@/hooks/use-acp-session-config-selection';
import { useComposerCycleCommands } from '@/hooks/use-composer-cycle-commands';
import { useConversationStreamItems } from '@/hooks/use-conversation-stream-items';
import { useConversationTail, useConversationVersion } from '@/hooks/use-conversation-view';
import { useDelayedFlag } from '@/hooks/use-delayed-flag';
import { useDisplayedContentSyncState } from '@/hooks/use-displayed-content-sync-state';
import { useDropZone } from '@/hooks/use-drop-zone';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import { useHistoryLiveWindow } from '@/hooks/use-history-live-window';
import { useMachineOnlineStatus, useRealOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useIsMobile } from '@/hooks/use-mobile';
import { useSessionAcpSelectorContext } from '@/hooks/use-session-acp-selector-context';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useSessionAgentSwitch } from '@/hooks/use-session-agent-switch';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useSessionMcpSelection } from '@/hooks/use-session-mcp-selection';
import { useSessionPendingConfig } from '@/hooks/use-session-pending-config';
import { useWorkspaceCloudMachines } from '@/hooks/use-workspace-cloud-machines';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useWorkspaceSenderProfile } from '@/hooks/use-workspace-sender-profile';
import { buildCloudMachineDisplayInfo } from '@/lib/cloud-machines';
import {
  collectConversationConfigSources,
  resolveInFlightTurnAgentConfigId,
  type ConversationView,
  type TurnIndexRow,
} from '@/lib/conversation-view';
import { resolveHistoryLiveSync } from '@/components/ai-gui/assistant-turn-timing';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { hasFileTransfer, readDroppedTransfer } from '@/lib/file-drop';
import { isSyncingRoomSyncState } from '@/lib/room-sync-state';
import {
  buildDraftUserHistoryEntry,
  ownDisplayName,
  type SessionAttachmentDraft,
} from '@/lib/session-attachment-draft';
import { resolveSessionContentSyncState } from '@/lib/session-content-sync-state';
import {
  resolveUnstartedTrailingDispatchAtMs,
  UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS,
} from '@/lib/session-dispatch-state';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import {
  getEffectiveSessionLastMessageAt,
  resolveManualUnreadLatch,
  sessionHasUnreadMessages,
  shouldAcknowledgeSessionFailure,
  shouldMarkSessionRead,
  type ReadReceiptSnapshot,
} from '@/lib/session-read-receipt';
import type { HistorySendDelivery } from '@/lib/session-send-delivery';
import { toast } from '@/lib/toast';
import { useWindowReadEngagement } from '@/lib/window-read-engagement';
import { useResolvedTheme } from '@/theme-provider';
import { BotConversationEmptyState } from './bot-conversation-empty-state';
import { BotMessageStream, type BotMessageStreamHandle } from './bot-message-stream';
import {
  BotNeedsYouIslandBanner,
  useBotNeedsYouController,
  usePendingBotDecisions,
} from './bot-needs-you-island';
import { useRegisterActiveBotInboxDecisions } from '../../inbox';
import { BotComposerReplyBanner } from './bot-reply-ui';
import { BotCollabApprovalBanner } from './bot-collab-approval-banner';
import {
  extractDirectColleagueBotRequest,
  resolveWorkspaceMemberDisplayName,
  submitDirectColleagueBotRequest,
} from './bot-collab-request-send';
import { buildBotThreadDirectoryIndex, type BotThreadDirectoryIndex } from './bot-thread-model';

const LazyBotObservabilityHeaderButton = lazy(() =>
  import('./bot-observability-panel').then((m) => ({ default: m.BotObservabilityHeaderButton }))
);

const DISPATCHING_TIMEOUT_MS = 3000;
const TITLE_SYNCING_INDICATOR_DELAY_MS = 400;

export interface BotThreadHostState {
  conversationView: ConversationView | null;
  threadIndex: BotThreadDirectoryIndex;
  agentActivityLabel: string | null;
  agentActivityTone: AgentActivityTone;
}

export interface BotChatSurfaceHandle {
  focusInput: () => void;
  setInputText: (text: string) => void;
  sendCoordinatorThreadReply: (prompt: string, replyTo?: BotReplyRef) => Promise<boolean>;
  scrollToMessage: (turnId: string) => void;
}

interface BotChatSurfaceProps {
  session: SessionMeta;
  bot?: WorkspaceBot | null;
  isVisible?: boolean;
  syncEnabled?: boolean;
  replyDraft?: BotReplyRef | null;
  onClearReplyDraft?: () => void;
  onOpenThread?: (threadRootId: string, previewHint?: string) => void;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  onRestoreSession?: () => void | Promise<void>;
  onThreadHostStateChange?: (state: BotThreadHostState) => void;
  /** Optional portal container in the top bar for the observability button. */
  toolbarContainer?: HTMLElement | null;
  /** Optional slot rendered at the end of the top bar toolbar (e.g. sidebar toggle). */
  toolbarEndSlot?: React.ReactNode;
}

const styles = stylex.create({
  root: {
    height: '100%',
    width: '100%',
    minHeight: 0,
    minWidth: 0,
    position: 'relative',
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    position: 'relative',
  },
  messageArea: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
  },
  stream: {
    flex: 1,
    minHeight: 0,
  },
  footer: {
    flexShrink: 0,
    position: 'relative',
    zIndex: 10,
    backgroundColor: colors.background,
  },
  toolbarRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
  },
  dropOverlay: {
    position: 'absolute',
    inset: 0,
    zIndex: 40,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'color-mix(in srgb, var(--background) 80%, transparent)',
    pointerEvents: 'none',
  },
  dropOverlayLabel: {
    paddingBlock: space[2],
    paddingInline: space[4],
    borderRadius: 9999,
    backgroundColor: colors.elevatedBackground,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    color: colors.label,
    fontSize: 13,
    fontWeight: 500,
  },
});

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isSessionStatusActive = (status: SessionStatus | null | undefined): boolean =>
  status != null && status.type !== 'idle';

const isSessionFinalizing = (status: SessionStatus | null | undefined): boolean =>
  status?.type === 'running' && status.phase === 'finalizing';

export const BotChatSurface = memo(
  forwardRef<BotChatSurfaceHandle, BotChatSurfaceProps>(function BotChatSurface(
    {
      session,
      bot = null,
      isVisible = true,
      syncEnabled = true,
      replyDraft = null,
      onClearReplyDraft,
      onOpenThread,
      onNavigateSession,
      onRestoreSession,
      onThreadHostStateChange,
      toolbarContainer,
      toolbarEndSlot,
    },
    ref
  ) {
    const { t } = useTranslation();
    const isMobile = useIsMobile();
    const resolvedTheme = useResolvedTheme();
    const isDark = resolvedTheme === 'dark';

    const workspaceId = useAtomValue(currentWorkspaceIdAtom);
    const { allBots: workspaceBots } = useWorkspaceBotsCatalog();
    const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
    const currentUser = useAtomValue(userAtom);
    const currentUserId = useWorkspaceLocalAccountId();
    const browserOnline = useAtomValue(browserOnlineAtom);
    const localMachineId = useAtomValue(localMachineIdAtom);
    const conversationFontSize = useAtomValue(conversationFontSizeAtom);
    const queuedMessageBehavior = useAtomValue(queuedMessageBehaviorAtom);
    const steerForceInterrupt = useAtomValue(steerForceInterruptAtom);
    const developerModeEnabled = useAtomValue(developerModeEnabledAtom);

    const { members: workspaceMembers, isMultiMember } = useWorkspaceMembers();
    const ensureCloudMachineAwake = useEnsureCloudMachineAwake();

    const streamRef = useRef<BotMessageStreamHandle>(null);
    const inputAreaRef = useRef<SessionChatInputAreaHandle>(null);
    const directDispatchInFlightRef = useRef(false);
    const [inputActionState, setInputActionState] = useState<'ready' | 'dispatching'>('ready');
    const [sendingMessageIds, setSendingMessageIds] = useState<ReadonlySet<string>>(
      () => new Set()
    );

    useEffect(() => {
      directDispatchInFlightRef.current = false;
      setInputActionState('ready');
      setSendingMessageIds(new Set());
    }, [session.id]);

    const {
      doc: sessionDoc,
      history: conversationView,
      addHistory: addSessionHistory,
      pushMessageQueue,
      removeMessageQueueItem,
      reorderMessageQueueItem,
      waitUntilSynced,
      ready: sessionDocReady,
      synced: sessionDocSynced,
      syncState: sessionDocSyncState,
      historySync,
    } = useSessionDoc(session.id, {
      enabled: true,
      syncEnabled,
    });

    const {
      markSessionRead,
      acknowledgeSessionFailure,
      touchSessionActivity,
      requestSessionDispatch,
      requestSessionSteer,
      requestSessionCancel,
      updateSessionMetadata,
    } = useSessionActions();

    const conversationVersion = useConversationVersion(conversationView);
    const { turns: sessionTailHistory, from: sessionTailFrom } = useConversationTail(
      conversationView,
      { extendToLastUserTurn: true }
    );

    const conversationConfigSources = useMemo(
      () =>
        conversationView ? collectConversationConfigSources(conversationView, sessionTailFrom) : [],
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [conversationVersion, conversationView, sessionTailFrom]
    );
    const durableConversationConfig = useMemo(
      () => resolveSessionConversationConfig(conversationConfigSources, sessionDoc?.mq ?? []),
      [conversationConfigSources, sessionDoc?.mq]
    );
    const durableConversationSourceFence = useMemo(
      () => resolveSessionConversationSourceFence(conversationConfigSources, sessionDoc?.mq ?? []),
      [conversationConfigSources, sessionDoc?.mq]
    );
    const {
      config: sessionConversationConfig,
      sourceFence: sessionConversationSourceFence,
      hasPendingConfig,
    } = useSessionPendingConfig({
      sessionId: session.id,
      pendingSends: runtime?.pendingSends,
      history: conversationView,
      config: durableConversationConfig,
      sourceFence: durableConversationSourceFence,
      documentReady: sessionDocReady,
    });
    const sessionRuntimeConfig = useMemo(
      () =>
        resolveSessionAcpRuntimeConfig(
          conversationConfigSources,
          sessionDoc?.mq ?? [],
          sessionDoc?.acpRuntimeConfig
        ),
      [sessionDoc?.acpRuntimeConfig, conversationConfigSources, sessionDoc?.mq]
    );

    const sessionHistoryLength = conversationView?.turnCount ?? 0;
    const isEmptyConversation = sessionDocReady && sessionHistoryLength === 0;
    const isArchivedSession = session.isArchived === true;

    const inFlightHistoryAgentConfigId = useMemo(
      () =>
        conversationView ? resolveInFlightTurnAgentConfigId(conversationView, session) : undefined,
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [conversationVersion, conversationView, session]
    );
    const agentSwitch = useSessionAgentSwitch({
      session,
      pendingSendAgentConfigId: hasPendingConfig
        ? sessionConversationConfig.agentConfigId
        : undefined,
      mq: sessionDoc?.mq,
      inFlightHistoryAgentConfigId,
      hasPendingConfig,
      conversationConfig: sessionConversationConfig,
      sessionRuntimeConfig,
      sessionRuntimeAvailableCommands: sessionDoc?.acpRuntimeConfig?.availableCommands,
      isEmptyConversation,
      isChildSession: false,
      hasRuntime: Boolean(runtime),
      onUpdateEmptyChildAgent: (config) => {
        void updateSessionMetadata(session.id, {
          agentConfigId: config.id,
          cliType: config.cliType,
          agentType: config.agentType,
        } as Partial<SessionMeta>).catch((error: unknown) => toast.error(getErrorMessage(error)));
      },
    });
    const {
      committedAgentConfig,
      switchesCommittedAgent,
      activeTarget: {
        agentConfigId: effectiveAgentConfigId,
        cliType: effectiveCliType,
        agentType: effectiveAgentType,
      },
    } = agentSwitch;

    const sessionConversationConfigRevision = `${session.id}:${
      sessionConversationSourceFence.currentTurnKey ?? ''
    }`;
    const sessionRunConfigTargetKey = getSessionRunConfigDraftTargetKey({
      agentConfigId: effectiveAgentConfigId,
      cliType: effectiveCliType,
      agentType: effectiveAgentType,
    });
    const {
      selection: sessionConfigSelection,
      candidates: sessionConfigCandidates,
      hasUserEdits: sessionRunConfigHasUserEdits,
      selectMode: handleModeChange,
      selectModel: handleModelChange,
      selectConfigOption: handleConfigOptionChange,
      captureForSend: captureRunConfigForSend,
    } = useAcpSessionConfigSelectionState({
      enabled: sessionDocReady || hasPendingConfig,
      targetKey: sessionRunConfigTargetKey,
      preferenceRevision: sessionConversationConfigRevision,
      preferences: agentSwitch.preferences,
      runtimePreferences: agentSwitch.runtimePreferences,
      storage: {
        kind: 'session-draft',
        scope:
          runtime?.accountId && runtime.workspaceId
            ? {
                accountId: runtime.accountId,
                workspaceId: runtime.workspaceId,
                sessionId: session.id,
              }
            : undefined,
      },
    });
    const {
      availableCommands,
      capabilityAuthority,
      configOptionSelectors,
      modeOptions,
      modelOptions,
      selectorOptions,
      sessionMachine,
    } = useSessionAcpSelectorContext({
      machineId: session.machineId,
      configId: effectiveAgentConfigId,
      cliType: effectiveCliType,
      agentType: effectiveAgentType,
      selectedModeId: sessionConfigCandidates.modeId,
      selectedModelId: sessionConfigCandidates.modelId,
      configOptionValues: sessionConfigCandidates.configOptionValues,
      sessionCommands: agentSwitch.sessionCommands,
    });
    const steerCapability = effectiveAgentConfigId
      ? sessionMachine?.acpCapabilities?.[getAcpCapabilityCacheKey(effectiveAgentConfigId)]
      : undefined;
    const nativeSteerSupport = !switchesCommittedAgent
      ? resolveNativeSteerSupport(capabilityAuthority, steerCapability)
      : 'unknown';
    const { selectedModeId, selectedModelId, configOptionValues } =
      useResolvedAcpSessionConfigSelection(sessionConfigSelection, selectorOptions, {
        cliType: effectiveCliType,
        agentType: effectiveAgentType,
      });

    const thinkEffortSelector = useMemo(
      () =>
        configOptionSelectors.find(
          (selector): selector is AcpSelectConfigOptionSelector =>
            selector.type === 'select' && isThoughtLevelSelector(selector)
        ),
      [configOptionSelectors]
    );
    const thinkEffortCurrent = thinkEffortSelector
      ? configOptionValues[thinkEffortSelector.configId]
      : undefined;
    useComposerCycleCommands({
      enabled: isVisible && syncEnabled,
      mode: {
        values: modeOptions.map((option) => option.value),
        current: selectedModeId,
        onSelect: handleModeChange,
      },
      model: {
        values: modelOptions.map((option) => option.value),
        current: selectedModelId,
        onSelect: handleModelChange,
      },
      thinkEffort: thinkEffortSelector
        ? {
            values: thinkEffortSelector.options.map((option) => option.value),
            current:
              typeof thinkEffortCurrent === 'string'
                ? thinkEffortCurrent
                : thinkEffortSelector.currentValue,
            onSelect: (value) => handleConfigOptionChange(thinkEffortSelector.configId, value),
          }
        : null,
      provider: null,
    });

    const catalogBotProfile = useBotProfileForSession(session);
    const botProfile = useMemo(
      () => (bot ? toBotProfile(bot) : catalogBotProfile),
      [bot, catalogBotProfile]
    );
    const mcpSelection = useSessionMcpSelection(sessionConversationConfig.mcpServerIds, {
      existingSession: true,
      disabled: isArchivedSession,
      scopeKey: session.id,
      defaultsTarget: { project: session.project, machineId: session.machineId },
      botDefaultMcpIds: botProfile?.mcpServerIds,
    });

    const isMachineRemoved = !sessionMachine;
    const isLocalSession = Boolean(localMachineId && session.machineId === localMachineId);
    const sessionMachineOnlineStatus = useMachineOnlineStatus(session.machineId);
    const realOnlineMachineIds = useRealOnlineMachineIds();
    const { machinesById: cloudMachinesById, wakingMachineIds: wakingCloudMachineIds } =
      useWorkspaceCloudMachines();
    const sessionCloudMachine = cloudMachinesById.get(session.machineId) ?? null;
    const sessionCloudDisplay = useMemo(
      () =>
        sessionCloudMachine
          ? buildCloudMachineDisplayInfo({
              cloudMachine: sessionCloudMachine,
              isRealOnline: realOnlineMachineIds.has(session.machineId),
              isWaking: wakingCloudMachineIds.has(session.machineId),
            })
          : null,
      [realOnlineMachineIds, session.machineId, sessionCloudMachine, wakingCloudMachineIds]
    );
    const isSessionCloudMachineWaking =
      sessionCloudDisplay?.displayState === 'waking' ||
      sessionCloudDisplay?.displayState === 'updating_spec';
    const isSessionCloudMachineSleeping =
      sessionCloudDisplay?.displayState === 'asleep' ||
      sessionCloudDisplay?.displayState === 'stopping';
    const presenceAvailable = useWorkspaceFeature('presence');
    const statusStripState = useMemo(
      () =>
        resolveSessionStatusStripState({
          browserOnline,
          presenceAvailable,
          machineRemoved: isMachineRemoved,
          machineOnlineStatus: sessionMachineOnlineStatus,
          cloudMachineWaking: isSessionCloudMachineWaking,
          cloudMachineSleeping: isSessionCloudMachineSleeping,
          machineName: sessionMachine?.name ?? null,
          machineId: sessionMachine ? session.machineId : undefined,
        }),
      [
        browserOnline,
        isMachineRemoved,
        isSessionCloudMachineSleeping,
        isSessionCloudMachineWaking,
        presenceAvailable,
        session.machineId,
        sessionMachine,
        sessionMachineOnlineStatus,
      ]
    );

    const liveSessionPresence = useAtomValue(sessionLivePresenceAtomFamily(session.id));
    const liveSessionStatus: SessionStatus | null = liveSessionPresence?.status ?? null;
    const isSessionActive = isSessionStatusActive(liveSessionStatus);
    const isFinalizing = isSessionFinalizing(liveSessionStatus);

    const sessionHistory = sessionTailHistory;
    const activeAssistantTurnId = useMemo(
      () => resolveActiveAssistantTurnId(sessionHistory),
      [sessionHistory]
    );

    const [dispatchClockNowMs, setDispatchClockNowMs] = useState(() => Date.now());
    const unstartedTrailingDispatchAtMs = useMemo(
      () => resolveUnstartedTrailingDispatchAtMs(sessionHistory),
      [sessionHistory]
    );
    useEffect(() => {
      if (unstartedTrailingDispatchAtMs === null) return;
      const remainingMs =
        unstartedTrailingDispatchAtMs + UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS - Date.now();
      if (remainingMs <= 0) {
        setDispatchClockNowMs(Date.now());
        return;
      }
      const timer = setTimeout(() => setDispatchClockNowMs(Date.now()), remainingMs + 50);
      return () => clearTimeout(timer);
    }, [unstartedTrailingDispatchAtMs]);

    const hasUnstartedTrailingUserTurn =
      unstartedTrailingDispatchAtMs !== null &&
      dispatchClockNowMs - unstartedTrailingDispatchAtMs < UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS;
    const hasPendingDispatch = inputActionState === 'dispatching' || hasUnstartedTrailingUserTurn;
    const isAgentBusy = isSessionActive || hasPendingDispatch;

    useEffect(() => {
      if (isSessionActive && directDispatchInFlightRef.current) {
        directDispatchInFlightRef.current = false;
        setInputActionState('ready');
      }
    }, [isSessionActive]);

    useEffect(() => {
      if (inputActionState !== 'dispatching') return;
      const timer = setTimeout(() => {
        directDispatchInFlightRef.current = false;
        setInputActionState('ready');
      }, DISPATCHING_TIMEOUT_MS);
      return () => clearTimeout(timer);
    }, [inputActionState]);

    const peekSessionStore = useCallback(
      () => runtime?.peekSessionStore?.(session.id),
      [runtime, session.id]
    );
    useSessionDocStaleReport({
      sessionId: session.id,
      docReady: sessionDocReady,
      syncEnabled,
      machineOnlineStatus: sessionMachineOnlineStatus,
      agentBusy: isAgentBusy,
      activeAssistantTurnId: activeAssistantTurnId ?? null,
      lastMessageAt: session.lastMessageAt,
      peekStore: peekSessionStore,
    });

    const permissionSessionHistory = sessionHistory as Parameters<
      typeof FloatingPermissionRequest
    >[0]['sessionHistory'];
    const isAwaitingQuestion = hasPendingAskUserQuestion(
      liveSessionStatus ?? undefined,
      permissionSessionHistory
    );
    const shouldReplaceComposerWithPermission =
      !isArchivedSession &&
      (hasPendingPermissionRequest(liveSessionStatus ?? undefined, permissionSessionHistory) ||
        isAwaitingQuestion);

    const pendingSenderUserId = currentUserId;
    const pendingSender = useWorkspaceSenderProfile({
      userId: pendingSenderUserId,
      workspaceId,
    });
    const pendingMessages = useSessionPendingMessages({
      sessionId: session.id,
      history: conversationView,
      user: pendingSender,
      showSenderIdentity: isMultiMember,
      conversationFontSize,
      onNavigateSession,
    });

    const coordinatorDefaultStatusLabel = t('bot.coordinator.defaultStatus', 'Looking into it…');
    const agentActivityLabel = isSessionActive
      ? isAwaitingQuestion
        ? t('sessions.statusIndicator.waitingForAnswer')
        : liveSessionStatus?.type === 'requestPermission'
          ? t('sessions.statusIndicator.requestPermission')
          : isFinalizing
            ? null
            : coordinatorDefaultStatusLabel
      : (hasPendingDispatch || pendingMessages.isSending) && statusStripState == null
        ? coordinatorDefaultStatusLabel
        : null;
    const agentActivityTone: AgentActivityTone =
      isSessionActive && (isAwaitingQuestion || liveSessionStatus?.type === 'requestPermission')
        ? 'warning'
        : 'primary';

    const threadIndex = useMemo(() => {
      const rows: TurnIndexRow[] = [];
      if (conversationView) {
        for (let i = 0; i < conversationView.turnCount; i += 1) {
          const row = conversationView.index(i);
          if (row) rows.push(row);
        }
      }
      return buildBotThreadDirectoryIndex(rows);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [conversationVersion, conversationView]);

    useEffect(() => {
      if (!onThreadHostStateChange) return;
      onThreadHostStateChange({
        conversationView: conversationView ?? null,
        threadIndex,
        agentActivityLabel,
        agentActivityTone,
      });
    }, [
      agentActivityLabel,
      agentActivityTone,
      conversationView,
      onThreadHostStateChange,
      threadIndex,
    ]);

    // Sync / content loading state
    const shouldShowTitleSyncing =
      !isEmptyConversation && sessionDocReady && isSyncingRoomSyncState(sessionDocSyncState);
    const effectiveTitleSyncing = useDelayedFlag(
      shouldShowTitleSyncing,
      TITLE_SYNCING_INDICATOR_DELAY_MS
    );
    const contentCaughtUpRef = useRef({ sessionId: session.id, caughtUp: false });
    if (contentCaughtUpRef.current.sessionId !== session.id) {
      contentCaughtUpRef.current = { sessionId: session.id, caughtUp: false };
    }
    if (sessionDocSyncState === 'synced') contentCaughtUpRef.current.caughtUp = true;
    const contentSyncState = useDisplayedContentSyncState(
      resolveSessionContentSyncState({
        docReady: sessionDocReady,
        historyLength: sessionHistoryLength,
        syncState: sessionDocSyncState,
        hasCaughtUp: contentCaughtUpRef.current.caughtUp,
        knownToHaveMessages: session.lastMessageAt != null,
      })
    );

    const historyLive = useHistoryLiveWindow(
      resolveHistoryLiveSync(sessionDocSyncState, browserOnline),
      session.id
    );

    // Unread entry anchor + read receipt acknowledgement
    const [unreadEntryState, setUnreadEntryState] = useState<{
      sessionId: SessionId;
      wasVisible: boolean;
      token: number;
      active: boolean;
    }>(() => ({
      sessionId: session.id,
      wasVisible: isVisible,
      token: isVisible ? 1 : 0,
      active: isVisible && sessionHasUnreadMessages(session),
    }));
    if (unreadEntryState.sessionId !== session.id || unreadEntryState.wasVisible !== isVisible) {
      const becameVisible =
        isVisible && (unreadEntryState.sessionId !== session.id || !unreadEntryState.wasVisible);
      setUnreadEntryState({
        sessionId: session.id,
        wasVisible: isVisible,
        token: becameVisible ? unreadEntryState.token + 1 : unreadEntryState.token,
        active: becameVisible
          ? sessionHasUnreadMessages(session)
          : unreadEntryState.sessionId === session.id
            ? unreadEntryState.active
            : false,
      });
    }
    const unreadEntry = useMemo<UnreadEntryAnchor | null>(
      () =>
        unreadEntryState.active && unreadEntryState.token > 0
          ? {
              token: unreadEntryState.token,
              active: true,
              synced: historyLive.sync === 'live',
            }
          : null,
      [historyLive.sync, unreadEntryState.active, unreadEntryState.token]
    );

    const {
      isWindowActive: isWindowReadActive,
      hasPageInteraction: hasWindowReadInteraction,
      engagementRevision: windowReadEngagementRevision,
      getLatestState: getLatestWindowReadEngagement,
    } = useWindowReadEngagement();
    const manualUnreadAtMessageRef = useRef<number | null>(null);
    const prevReadSnapshotRef = useRef<ReadReceiptSnapshot | null>(null);

    useEffect(() => {
      const lastMessageAt = getEffectiveSessionLastMessageAt(session);
      const lastReadAt =
        typeof session.lastReadAt === 'string' && session.lastReadAt
          ? Date.parse(session.lastReadAt) || null
          : typeof session.lastReadAt === 'number'
            ? session.lastReadAt
            : null;
      const nextSnapshot: ReadReceiptSnapshot = {
        sessionId: session.id,
        isVisible,
        lastMessageAt,
        lastReadAt,
      };
      const manualUnreadAt = resolveManualUnreadLatch(
        prevReadSnapshotRef.current,
        nextSnapshot,
        manualUnreadAtMessageRef.current
      );
      prevReadSnapshotRef.current = nextSnapshot;
      manualUnreadAtMessageRef.current = manualUnreadAt;

      const manualUnreadLatched =
        manualUnreadAt !== null && lastMessageAt !== null && lastMessageAt <= manualUnreadAt;
      const liveEngagement = getLatestWindowReadEngagement();
      const readGate = {
        rendersConversation: true,
        isVisible,
        isWindowActive: isWindowReadActive && liveEngagement.isWindowActive,
        hasPageInteraction: hasWindowReadInteraction && liveEngagement.hasPageInteraction,
      };
      const needsRead =
        !manualUnreadLatched && shouldMarkSessionRead({ ...readGate, lastMessageAt, lastReadAt });
      const needsFailureAck = shouldAcknowledgeSessionFailure({
        ...readGate,
        isTabClosed: session.isTabClosed,
        isArchived: session.isArchived,
        lastFailedUserMsgId: session.lastFailedUserMsgId,
        lastHandledUserMsgId: session.lastHandledUserMsgId,
        lastSeenFailedUserMsgId: session.lastSeenFailedUserMsgId,
      });
      if (needsRead) {
        void markSessionRead(session.id, lastMessageAt).catch((error: unknown) => {
          console.warn('Failed to mark Bot session as read', error);
        });
      } else if (needsFailureAck && session.lastFailedUserMsgId) {
        void acknowledgeSessionFailure(session.id, session.lastFailedUserMsgId).catch(
          (error: unknown) => {
            console.warn('Failed to acknowledge Bot session failure', error);
          }
        );
      }
    }, [
      acknowledgeSessionFailure,
      getLatestWindowReadEngagement,
      hasWindowReadInteraction,
      isVisible,
      isWindowReadActive,
      markSessionRead,
      session,
      windowReadEngagementRevision,
    ]);

    const trackMessageSend = useCallback(
      (messageId: string) => {
        setSendingMessageIds((prev) => new Set(prev).add(messageId));
        waitUntilSynced()
          .then(() => {
            setSendingMessageIds((prev) => {
              const next = new Set(prev);
              next.delete(messageId);
              return next;
            });
          })
          .catch(() => {
            setSendingMessageIds((prev) => {
              const next = new Set(prev);
              next.delete(messageId);
              return next;
            });
          });
      },
      [waitUntilSynced]
    );

    const buildTurnInputConfig = useCallback(
      (
        inputBlocks: SessionInputBlock[],
        options?: {
          modeIdOverride?: string | null;
          modelIdOverride?: string | null;
          configOptionValuesOverride?: Record<string, AcpConfigOptionValue>;
          agentRole?: SessionTurnAgentRoleSelection;
          mcpServerIds?: readonly McpServerId[];
          replyTo?: BotReplyRef;
        }
      ) => {
        const turnModeId =
          options?.modeIdOverride !== undefined ? options.modeIdOverride : selectedModeId;
        const turnModelId =
          options?.modelIdOverride !== undefined ? options.modelIdOverride : selectedModelId;
        const turnConfigOptionValues = options?.configOptionValuesOverride ?? configOptionValues;
        const turnPlan = agentSwitch.prepareTurnSend();
        const mcpIds = [...(options?.mcpServerIds ?? mcpSelection.selectedIds)];
        const inputConfig = buildSessionTurnInputConfig({
          inputBlocks,
          ...(turnPlan.fields.agentConfigId
            ? { agentConfigId: turnPlan.fields.agentConfigId }
            : {}),
          cliType: turnPlan.fields.cliType,
          agentType: turnPlan.fields.agentType,
          modeId: turnModeId,
          modelId: turnModelId,
          configOptionValues: turnConfigOptionValues,
          replyTo: options?.replyTo,
          mcpServerIds: mcpIds,
          agentRoleId:
            options?.agentRole?.agentRoleId ?? (options?.agentRole === null ? null : undefined),
          agentRoleRevision: options?.agentRole?.agentRoleRevision,
          memory:
            options?.agentRole === undefined
              ? sessionConversationConfig.memory
              : options.agentRole?.memory,
          agentRoleSnapshot: options?.agentRole?.agentRoleSnapshot,
          resume: turnPlan.fields.resume,
        });
        const runConfigOnAccepted =
          turnPlan.kind === 'composer-turn' ? captureRunConfigForSend(inputConfig) : undefined;
        const onAccepted =
          turnPlan.kind === 'composer-turn'
            ? () => {
                runConfigOnAccepted?.();
                turnPlan.onAccepted();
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
        agentSwitch,
        captureRunConfigForSend,
        configOptionValues,
        mcpSelection.selectedIds,
        selectedModeId,
        selectedModelId,
        sessionConversationConfig.memory,
      ]
    );

    const enqueueInputBlocks = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        options: {
          delivery: HistorySendDelivery;
          attachments?: SessionAttachmentDraft[];
          agentRole?: SessionTurnAgentRoleSelection;
          mcpServerIds?: readonly McpServerId[];
          replyTo?: BotReplyRef;
        }
      ): Promise<boolean> => {
        try {
          const { delivery } = options;
          const { inputConfig, onAccepted } = buildTurnInputConfig(inputBlocks, options);
          const derivedUserId = currentUserId ?? session.userId;

          const pendingHistoryEntry = buildDraftUserHistoryEntry(
            {
              userId: derivedUserId,
              userName: ownDisplayName(currentUser, derivedUserId),
              inputBlocks,
              timestamp: new Date().toISOString(),
              inputConfig,
              status: delivery.kind === 'guide' ? 'pending_apply' : 'pending',
            },
            options.attachments
          );
          if (!pendingHistoryEntry) return false;

          const { entry: historyEntry, accepted } = await addSessionHistory(pendingHistoryEntry, {
            delivery,
            attachments: options.attachments,
            onAccepted,
          });
          const userTurnId = historyEntry.id;
          touchSessionActivity(session.id).catch((err: unknown) => {
            console.warn('Failed to update Bot session activity', err);
          });
          trackMessageSend(userTurnId);

          if (delivery.kind === 'dispatch') {
            if (delivery.interruptTurnId && accepted !== 'pending') {
              setInputActionState('ready');
              try {
                await requestSessionCancel(session.id, delivery.interruptTurnId, {
                  interrupt: true,
                });
              } catch (error) {
                toast.error(t('sessions.interruptFailed', 'Failed to interrupt current task'), {
                  description: getErrorMessage(error),
                });
              }
            }
            void requestSessionDispatch(session.id, userTurnId, {
              inputConfig,
              machineId: session.machineId,
            }).catch((err: unknown) => {
              directDispatchInFlightRef.current = false;
              setInputActionState('ready');
              toast.error(t('sessions.sendError'), { description: getErrorMessage(err) });
            });
          } else if (delivery.kind === 'guide') {
            void requestSessionSteer(session.id, delivery.expectedTurnId, userTurnId, {
              machineId: session.machineId,
            }).catch((error: unknown) => {
              toast.error(t('sessions.sendError'), { description: getErrorMessage(error) });
            });
          }

          if (delivery.kind !== 'guide') {
            streamRef.current?.anchorMessage(userTurnId);
          }
          return true;
        } catch (err) {
          toast.error(t('sessions.sendError'), { description: getErrorMessage(err) });
          return false;
        }
      },
      [
        addSessionHistory,
        buildTurnInputConfig,
        currentUser,
        currentUserId,
        requestSessionCancel,
        requestSessionDispatch,
        requestSessionSteer,
        session.id,
        session.machineId,
        session.userId,
        t,
        touchSessionActivity,
        trackMessageSend,
      ]
    );

    const queueInputBlocks = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        options?: {
          attachments?: SessionAttachmentDraft[];
          agentRole?: SessionTurnAgentRoleSelection;
          mcpServerIds?: readonly McpServerId[];
          replyTo?: BotReplyRef;
        }
      ): Promise<boolean> => {
        try {
          const { queuedInputConfig, onAccepted } = buildTurnInputConfig(inputBlocks, options);
          const derivedUserId = currentUserId ?? session.userId;
          const userTurnId = uuidv4();
          await pushMessageQueue(
            {
              task: queueTask(inputBlocks, options?.attachments),
              project: session.project,
              userId: derivedUserId,
              userName: ownDisplayName(currentUser, derivedUserId),
              userTurnId,
              acpSessionConfig: queuedInputConfig,
              attachments: options?.attachments,
            },
            { onAccepted }
          );
          return true;
        } catch (err) {
          toast.error(t('sessions.queueError', 'Failed to queue message'), {
            description: getErrorMessage(err),
          });
          return false;
        }
      },
      [
        buildTurnInputConfig,
        currentUser,
        currentUserId,
        pushMessageQueue,
        session.project,
        session.userId,
        t,
      ]
    );

    const dispatchInputBlocks = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        options?: SessionSendMessageOptions & { agentRole?: SessionTurnAgentRoleSelection }
      ): Promise<boolean> => {
        const normalized = normalizeSessionInputBlocks(inputBlocks, '');
        if (normalized.length === 0 && !options?.attachments?.length) return false;
        if (!sessionDocReady || isArchivedSession) return false;

        const submitRoute = resolveSessionMessageSubmitRoute({
          forceDirect: false,
          forceQueue: false,
          invertBehavior: options?.invertSubmitBehavior === true,
          isPromptBusy: isAgentBusy,
          hasUnfinishedAssistantTurn: activeAssistantTurnId != null,
          queuedMessageBehavior,
          nativeSteerSupport,
          steerForceInterrupt,
        });
        void ensureCloudMachineAwake(session.machineId, { reason: 'send' });

        const sharedOptions = {
          agentRole: options?.agentRole,
          attachments: options?.attachments,
          mcpServerIds: options?.mcpServerIds,
          replyTo: options?.replyTo,
        };

        if (submitRoute.type === 'queue') {
          return await queueInputBlocks(normalized, sharedOptions);
        }
        if (submitRoute.type === 'interrupt_and_queue' && activeAssistantTurnId) {
          return await enqueueInputBlocks(normalized, {
            delivery: { kind: 'dispatch', interruptTurnId: activeAssistantTurnId },
            ...sharedOptions,
          });
        }
        if (submitRoute.type === 'guide' && activeAssistantTurnId) {
          return await enqueueInputBlocks(normalized, {
            delivery: { kind: 'guide', expectedTurnId: activeAssistantTurnId },
            ...sharedOptions,
          });
        }
        if (directDispatchInFlightRef.current) return false;

        directDispatchInFlightRef.current = true;
        setInputActionState('dispatching');
        const accepted = await enqueueInputBlocks(normalized, {
          delivery: { kind: 'dispatch' },
          ...sharedOptions,
        });
        if (!accepted || runtime?.pendingSends?.hasSession(session.id)) {
          directDispatchInFlightRef.current = false;
          setInputActionState('ready');
        }
        return accepted;
      },
      [
        activeAssistantTurnId,
        enqueueInputBlocks,
        ensureCloudMachineAwake,
        isAgentBusy,
        isArchivedSession,
        nativeSteerSupport,
        queueInputBlocks,
        queuedMessageBehavior,
        runtime?.pendingSends,
        session.id,
        session.machineId,
        sessionDocReady,
        steerForceInterrupt,
      ]
    );

    const isOwnPrimaryBot = Boolean(
      bot &&
      bot.kind === 'primary' &&
      pendingSenderUserId &&
      bot.ownerUserId === pendingSenderUserId
    );

    const handleSendMessage = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        agentRole: SessionTurnAgentRoleSelection,
        options?: SessionSendMessageOptions
      ): Promise<boolean> => {
        const directCollabMatch = isOwnPrimaryBot
          ? extractDirectColleagueBotRequest({
              inputBlocks,
              hasAttachments: Boolean(options?.attachments?.length),
              bots: workspaceBots,
              currentUserId: pendingSenderUserId,
              workspaceId,
            })
          : null;
        if (directCollabMatch && runtime && pendingSenderUserId) {
          try {
            const toOwnerName = resolveWorkspaceMemberDisplayName(
              workspaceMembers,
              directCollabMatch.targetBot.ownerUserId
            );
            const fromUserName =
              pendingSender?.name?.trim() ||
              resolveWorkspaceMemberDisplayName(workspaceMembers, pendingSenderUserId) ||
              ownDisplayName(currentUser, pendingSenderUserId) ||
              undefined;
            await submitDirectColleagueBotRequest({
              runtime,
              match: directCollabMatch,
              fromUserId: pendingSenderUserId,
              fromUserName,
              fromSessionId: session.id,
              fromBotId: bot?.id,
              toOwnerName,
            });
            return true;
          } catch (error) {
            toast.error(
              t('bot.collab.sendFailed', 'Failed to send request'),
              error instanceof Error ? { description: error.message } : undefined
            );
            return false;
          }
        }
        return await mcpSelection.send(
          session.id,
          options,
          (mcpServerIds) =>
            dispatchInputBlocks(inputBlocks, { ...options, agentRole, mcpServerIds }),
          (failed) => {
            reportMcpDefaultsBlocked(
              t,
              failed,
              mcpSelection.retryDefaults,
              () => {
                void dispatchInputBlocks(inputBlocks, {
                  ...options,
                  agentRole,
                  mcpServerIds: [],
                  skipMcpOnce: true,
                });
              },
              session.id,
              mcpSelection.recoveryGeneration
            );
          }
        );
      },
      [
        bot?.id,
        currentUser,
        dispatchInputBlocks,
        isOwnPrimaryBot,
        mcpSelection,
        pendingSender,
        pendingSenderUserId,
        runtime,
        session.id,
        t,
        workspaceBots,
        workspaceId,
        workspaceMembers,
      ]
    );

    const handleStop = useCallback(async () => {
      if (!activeAssistantTurnId) return;
      try {
        await requestSessionCancel(session.id, activeAssistantTurnId);
      } catch (error) {
        toast.error(t('sessions.stopError', 'Failed to stop'), {
          description: getErrorMessage(error),
        });
      }
    }, [activeAssistantTurnId, requestSessionCancel, session.id, t]);

    const handleRemoveQueueItem = useCallback(
      async (itemId: string) => {
        await removeMessageQueueItem(itemId);
      },
      [removeMessageQueueItem]
    );

    const handleScrollToMessage = useCallback((turnId: string) => {
      streamRef.current?.scrollToMessage(turnId);
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        focusInput: () => {
          inputAreaRef.current?.focusInput();
        },
        setInputText: (text: string) => {
          inputAreaRef.current?.setInputText(text);
          inputAreaRef.current?.focusInput();
        },
        sendCoordinatorThreadReply: async (prompt: string, replyTo?: BotReplyRef) => {
          const trimmed = prompt.trim();
          if (!trimmed) return false;
          return await dispatchInputBlocks([{ type: 'text', text: trimmed }], { replyTo });
        },
        scrollToMessage: handleScrollToMessage,
      }),
      [dispatchInputBlocks, handleScrollToMessage]
    );

    const pendingDecisions = usePendingBotDecisions({
      enabled: true,
      sessionId: session.id,
      history: sessionHistory,
      hasPendingLocalUserMessage: pendingMessages.localUserMessages.length > 0,
    });

    const registeredInGlobalInbox = useRegisterActiveBotInboxDecisions({
      bot,
      pendingItems: pendingDecisions,
      onJumpToTurn: handleScrollToMessage,
    });

    const needsYouController = useBotNeedsYouController({
      enabled: !registeredInGlobalInbox,
      sessionId: session.id,
      history: sessionHistory,
      pendingItems: pendingDecisions,
      hasPendingLocalUserMessage: pendingMessages.localUserMessages.length > 0,
    });

    const queueItems = useMemo(
      () => [...((sessionDoc?.mq ?? []) as MessageQueueItem[])],
      [sessionDoc?.mq]
    );
    const hasPendingQueue = useHasPendingQueueRecords(session.id, queueItems);

    const fileDropZone = useDropZone({
      enabled: !isArchivedSession && !isMachineRemoved,
      accepts: hasFileTransfer,
      onDrop: (dataTransfer) => {
        const { files } = readDroppedTransfer(dataTransfer);
        if (files.length > 0) {
          inputAreaRef.current?.handleImageDrop(files);
        }
      },
    });

    const {
      initialWindowReady,
      items: streamItems,
      onVisibleTurnRangeChange,
    } = useConversationStreamItems(conversationView ?? null, session.id);

    const composerAgent = useMemo(() => agentSwitch.resolveComposerAgent(), [agentSwitch]);

    const observabilityNode = developerModeEnabled ? (
      <Suspense fallback={null}>
        <LazyBotObservabilityHeaderButton
          coordinatorSessionId={session.id}
          machineId={session.machineId}
          history={sessionHistory}
          conversationView={conversationView ?? null}
        />
      </Suspense>
    ) : null;

    const replyBannerNode =
      replyDraft && onClearReplyDraft ? (
        <BotComposerReplyBanner
          reply={replyDraft}
          onClear={onClearReplyDraft}
          onOpenThread={onOpenThread}
        />
      ) : null;

    const showInitialSkeleton =
      contentSyncState === 'cold' && sessionHistoryLength === 0 && !sessionDocSynced;

    return (
      <SessionLinkProvider enabled={Boolean(onNavigateSession)} onNavigate={onNavigateSession}>
        {toolbarContainer
          ? createPortal(
              <div {...stylex.props(styles.toolbarRow)}>
                {observabilityNode}
                {toolbarEndSlot}
              </div>,
              toolbarContainer
            )
          : null}
        <SessionConversationPage {...stylex.props(styles.root)} {...fileDropZone.handlers}>
          {fileDropZone.isActive ? (
            <div {...stylex.props(styles.dropOverlay)}>
              <div {...stylex.props(styles.dropOverlayLabel)}>
                {t('sessions.drop.files', 'Drop to attach')}
              </div>
            </div>
          ) : null}
          <div {...stylex.props(styles.body)}>
            <BotCollabApprovalBanner bot={bot} />
            <div {...stylex.props(styles.messageArea)}>
              {!registeredInGlobalInbox ? (
                <BotNeedsYouIslandBanner
                  controller={needsYouController}
                  onJumpToTurn={handleScrollToMessage}
                />
              ) : null}
              <ErrorBoundary
                name="BotMessageStream"
                variant="section"
                resetKeys={[session.id]}
                fallbackRender={(props) => <MessageListErrorFallback {...props} />}
              >
                {showInitialSkeleton ? (
                  <ConversationSkeleton />
                ) : (
                  <MessageSendStatusContext.Provider value={sendingMessageIds}>
                    <BotMessageStream
                      key={session.id}
                      ref={streamRef}
                      sessionId={session.id}
                      items={streamItems}
                      initialWindowReady={initialWindowReady}
                      showSenderIdentity={isMultiMember}
                      isVisible={isVisible}
                      unreadEntry={unreadEntry}
                      xstyle={styles.stream}
                      emptyState={
                        botProfile ? <BotConversationEmptyState profile={botProfile} /> : undefined
                      }
                      trailingContent={pendingMessages.trailingContent}
                      localUserMessages={pendingMessages.localUserMessages}
                      onNavigateSession={onNavigateSession}
                      onVisibleTurnRangeChange={onVisibleTurnRangeChange}
                      conversationFontSize={conversationFontSize}
                      agentActivityLabel={agentActivityLabel}
                      agentActivityTone={agentActivityTone}
                    />
                  </MessageSendStatusContext.Provider>
                )}
              </ErrorBoundary>
            </div>

            <div {...stylex.props(styles.footer)}>
              <FloatingPermissionRequest
                onRespond={() => {
                  void ensureCloudMachineAwake(session.machineId, { reason: 'send' });
                }}
                liftAboveKeyboard={isMobile}
                sessionId={session.id}
                sessionStatus={liveSessionStatus ?? undefined}
                sessionHistory={permissionSessionHistory}
                onStop={() => {
                  void handleStop();
                }}
              />

              <SessionInfoBar
                status={statusStripState}
                machine={
                  sessionMachine
                    ? {
                        machineId: session.machineId,
                        name: sessionMachine.name,
                        ownerName: workspaceMembers.find(
                          (member) => member.userId === sessionMachine.ownerUserId
                        )?.name,
                        isOwn:
                          Boolean(currentUserId) && sessionMachine.ownerUserId === currentUserId,
                        isCurrent: localMachineId ? isLocalSession : undefined,
                        onlineStatus: sessionMachineOnlineStatus,
                        cloud: sessionCloudDisplay,
                      }
                    : null
                }
                compactMachineInfo={isMobile}
                historySync={historySync}
                syncStatus={
                  isMobile
                    ? null
                    : contentSyncState === 'catching-up'
                      ? 'updating'
                      : effectiveTitleSyncing
                        ? 'syncing'
                        : null
                }
                queue={
                  (queueItems.length > 0 || hasPendingQueue) &&
                  !shouldReplaceComposerWithPermission ? (
                    <MessageQueueDisplay
                      sessionId={session.id}
                      items={queueItems}
                      onRemove={handleRemoveQueueItem}
                      onReorder={reorderMessageQueueItem}
                      onEditStart={() => undefined}
                      onSteer={() => undefined}
                      showSteerAction={false}
                      roomy={isMobile}
                      footerPosition={isMobile ? 'inline' : 'below'}
                    />
                  ) : undefined
                }
              />

              {!shouldReplaceComposerWithPermission ? (
                <SessionChatInputArea
                  ref={inputAreaRef}
                  session={session}
                  allowBotMentions={isOwnPrimaryBot}
                  excludeBotId={bot?.id ?? null}
                  isVisible={isVisible}
                  sessionLocalProjectRootPath={null}
                  isMachineRemoved={isMachineRemoved}
                  isAgentBusy={isAgentBusy}
                  canStopAgent={activeAssistantTurnId != null}
                  isDark={isDark}
                  isEmptyConversation={isEmptyConversation}
                  selectedModeId={selectedModeId}
                  selectedModelId={selectedModelId}
                  durableAgentRoleId={sessionConversationConfig.agentRoleId}
                  durableAgentRoleRevision={sessionConversationConfig.agentRoleRevision}
                  durableAgentRoleSourceTurnKey={sessionConversationSourceFence.currentTurnKey}
                  durableAgentRoleKnownTurnKeys={sessionConversationSourceFence.knownTurnKeys}
                  durableAgentRoleReady={sessionDocReady || hasPendingConfig}
                  runConfigHasUserEdits={sessionRunConfigHasUserEdits}
                  modeOptions={modeOptions}
                  modelOptions={modelOptions}
                  quotaConfig={committedAgentConfig}
                  configOptionSelectors={configOptionSelectors}
                  configOptionValues={configOptionValues}
                  availableCommands={availableCommands}
                  commandsEnabled={isVisible}
                  mcp={mcpSelection.menu}
                  mcpSelectionReady={mcpSelection.ready}
                  mcpDefaultsFailed={mcpSelection.defaultsFailed}
                  onRetryMcpDefaults={mcpSelection.retryDefaults}
                  hideTopSpacer
                  onModeChange={handleModeChange}
                  onModelChange={handleModelChange}
                  onConfigOptionChange={handleConfigOptionChange}
                  onSendMessage={handleSendMessage}
                  onRestoreSession={onRestoreSession}
                  onStop={() => {
                    void handleStop();
                  }}
                  onRemoveQueueItem={handleRemoveQueueItem}
                  composerAgent={composerAgent}
                  messageHistory={conversationView}
                  replyBanner={replyBannerNode}
                  replyTo={replyDraft}
                  onReplySubmitted={onClearReplyDraft}
                />
              ) : null}
            </div>
          </div>
        </SessionConversationPage>
      </SessionLinkProvider>
    );
  })
);

BotChatSurface.displayName = 'BotChatSurface';
