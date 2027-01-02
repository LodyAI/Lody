import { usePendingInteractions } from '@/components/sessions/use-pending-interactions';
import * as stylex from '@stylexjs/stylex';
import {
  canManageWorkspaceBot,
  createBotReplyRef,
  extractPromptPreviewFromInputBlocks,
  findManagedActiveWorkspaceBot,
  normalizeSessionInputBlocks,
  resolveActiveAssistantTurnId,
  resolveSessionConversationConfig,
  toBotProfile,
  type BotInboxCardDoc,
  type BotReplyRef,
  type GenuiConnectorSetupRequest,
  type MessageQueueItem,
  type SessionId,
  type SessionInputBlock,
  type SessionMeta,
  type SessionPullRequestView,
  type SessionStatus,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import {
  isOwnPrimaryBotSession,
  useBotProfileForSession,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  authTokenAtom,
  conversationFontSizeAtom,
  currentWorkspaceIdAtom,
  queuedMessageBehaviorAtom,
  steerForceInterruptAtom,
  userAtom,
} from '@/atoms';
import { browserOnlineAtom } from '@/atoms/control-connection';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { sessionLivePresenceAtomFamily } from '@/atoms/presence';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  ConversationLoadFailed,
  ConversationSkeleton,
} from '@/components/ai-gui/conversation-sync-placeholders';
import { MessageSendStatusContext } from '@/components/ai-gui/message-send-status-context';
import { SessionLinkProvider } from '@/components/ai-gui/session-link-context';
import {
  SessionGenuiProvider,
  useSessionGenuiHost,
  useSessionGenuiTurnNotes,
} from '@/components/ai-gui/genui/use-session-genui-host';
import type { AgentActivityTone } from '@/components/ai-gui/view';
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
  useHasPendingQueueRecords,
} from '@/components/sessions/message-queue';
import { MessageListErrorFallback } from '@/components/sessions/message-list-error-fallback';
import {
  SessionChatInputArea,
  restorePendingSendDraftToSessionCaches,
  type SessionChatInputAreaHandle,
  type SessionSendMessageOptions,
} from '@/components/sessions/session-chat-input-area';
import { SessionConversationPage } from '@/components/sessions/session-conversation-page';
import { SessionInfoBar } from '@/components/sessions/session-info-bar';
import { resolveSessionMessageSubmitRoute } from '@/components/sessions/session-message-submit-route';
import { resolveSessionStatusStripState } from '@/components/sessions/session-status-strip';
import { useSessionDocStaleReport } from '@/components/sessions/use-session-doc-stale-report';
import {
  isThoughtLevelSelector,
  type AcpSelectConfigOptionSelector,
} from '@/components/shared/acp-selector-options';
import { useComposerCycleCommands } from '@/hooks/use-composer-cycle-commands';
import { useConversationStreamItems } from '@/hooks/use-conversation-stream-items';
import { useConversationTail, useConversationVersion } from '@/hooks/use-conversation-view';
import { useDelayedFlag } from '@/hooks/use-delayed-flag';
import { useSessionContentSyncState } from '@/hooks/use-displayed-content-sync-state';
import { useDropZone } from '@/hooks/use-drop-zone';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import { useHistoryLiveWindow } from '@/hooks/use-history-live-window';
import { useMachineOnlineStatus, useRealOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useIsMobile } from '@/hooks/use-mobile';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useSessionMcpSelection } from '@/hooks/use-session-mcp-selection';
import { useSessionReadReceipts } from '@/hooks/use-session-read-receipts';
import { useSessionSendPipeline } from '@/hooks/use-session-send-pipeline';
import { useWorkspaceCloudMachines } from '@/hooks/use-workspace-cloud-machines';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useWorkspaceSenderProfile } from '@/hooks/use-workspace-sender-profile';
import { buildCloudMachineDisplayInfo } from '@/lib/cloud-machines';
import {
  collectConversationConfigSources,
  type ConversationView,
  type TurnIndexRow,
} from '@/lib/conversation-view';
import { resolveHistoryLiveSync } from '@/components/ai-gui/assistant-turn-timing';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { hasFileTransfer, readDroppedTransfer } from '@/lib/file-drop';
import { isSyncingRoomSyncState } from '@/lib/room-sync-state';
import { ownDisplayName } from '@/lib/session-attachment-draft';
import { isSessionContextCompacting } from '@/lib/session-context-compaction';
import {
  resolveUnstartedTrailingDispatchAtMs,
  UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS,
} from '@/lib/session-dispatch-state';
import { useWindowClipboard } from '@/lib/popup-window-context';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { resolveSessionRateLimits } from '@/lib/session-usage';
import { toast } from '@/lib/toast';
import { useResolvedTheme } from '@/theme-provider';
import { BotConversationEmptyState } from './bot-conversation-empty-state';
import { BotMessageStream, type BotMessageStreamHandle } from './bot-message-stream';
import { Dialog } from '@lody/ui/dialog';
import type { SessionFilePayload, SessionImagePayload } from '@lody/shared';
import { ImageGroupBubble, SessionFileGroup } from '@/components/ai-gui/view';
import { BotNeedsYouDeck, type BotDeckPreviewTarget } from './bot-needs-you-deck';
import { protectedAttachmentBlob } from '@/lib/encrypted-session-attachment';
import { buildSessionFileDownloadUrl } from '@/lib/session-file-upload';
import { getSessionImageBlobUrl } from '@/lib/session-image-cache';
import { BotQuestionEyebrow } from './bot-question-card';
import { findLatestOpenBotQuestion } from './bot-stream-model';
import { sendBotInboxAction } from '@/lib/bot-inbox-client';
import { Inbox, X as CloseIcon } from 'lucide-react';

import {
  hydrateBotMentionsFromText,
  useBotMentionItems,
} from '@/components/mentions/mention-bot-source';
import { BotComposerReplyBanner } from './bot-reply-ui';
import { BotCollabApprovalBanner } from './bot-collab-approval-banner';
import { BotCollabMultipleTargetsHint, BotCollabSendModeBanner } from './bot-collab-send-bar';
import {
  appendDirectRequestCard,
  formatBotCollabSendError,
  isLongColleagueMessage,
  readDirectColleagueMessage,
  resolveColleagueMentionTarget,
  resolveWorkspaceMemberDisplayName,
  sendColleagueRequest,
  type ColleagueSendMode,
} from './bot-collab-request-send';
import { buildBotThreadDirectoryIndex, type BotThreadDirectoryIndex } from './bot-thread-model';
import { useBotRunConfig } from './bot-run-config';
import { ConnectorSetupDialog, type ConnectorSetupCompletedEvent } from './connector-setup-dialog';

const NOOP_CAPTURE_RUN_CONFIG = () => undefined;

const DISPATCHING_TIMEOUT_MS = 3000;
const TITLE_SYNCING_INDICATOR_DELAY_MS = 400;
const MULTIPLE_COLLEAGUES = 'multiple';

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
  botAvatarUrl?: string | null;
  onOpenBotSettings?: () => void;
  isVisible?: boolean;
  syncEnabled?: boolean;
  replyDraft?: BotReplyRef | null;
  onClearReplyDraft?: () => void;
  onOpenThread?: (threadRootId: string, previewHint?: string) => void;
  onOpenPr?: (
    ownerSessionId: SessionId | null,
    pr: Pick<SessionPullRequestView, 'repoFullName' | 'number' | 'url'>
  ) => boolean | void;
  onOpenPreview?: (target: BotDeckPreviewTarget) => boolean | void;
  onOpenSession?: (sessionId: SessionId) => void;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  onFilePathClick?: (filePath: string) => void;
  onRestoreSession?: () => void | Promise<void>;
  onThreadHostStateChange?: (state: BotThreadHostState) => void;
  /** Optional portal container in the top bar for `toolbarEndSlot`. */
  toolbarContainer?: HTMLElement | null;
  /** Optional slot rendered at the end of the top bar toolbar (e.g. sidebar toggle). */
  toolbarEndSlot?: React.ReactNode;
  /** Controls rendered on the left edge of the centered-avatar top row (desktop). */
  headerLeftSlot?: React.ReactNode;
  /** Controls rendered on the right edge of the centered-avatar top row (desktop). */
  headerRightSlot?: React.ReactNode;
  /** Window inset styles for the left edge of the centered-avatar top row. */
  headerLeftXstyle?: stylex.StyleXStyles;
  /** Window inset styles for the right edge of the centered-avatar top row. */
  headerRightXstyle?: stylex.StyleXStyles;
  /** Render the frameless Electron drag strip across the single top row. */
  showWindowDragStrip?: boolean;
  /** Channel view (`rows`) mode: top-to-bottom Slack-like message rows without the centered floating Bot avatar header. */
  channelView?: boolean;
  /** Suppress the floating 52px Bot avatar identity header (e.g. mobile or Channel view breadcrumb header). */
  hideIdentityHeader?: boolean;
  /** Optional custom empty state (e.g. `BotChatEmptyChannelView` for empty custom channels). */
  customEmptyState?: React.ReactNode;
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
    transitionProperty: 'opacity, filter',
    transitionDuration: '200ms',
    transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
  },
  messageAreaBlurred: {
    opacity: 0.42,
    filter: 'blur(2.5px)',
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
  eyebrowStack: {
    display: 'flex',
    flexDirection: 'column',
  },
  eyebrowDivider: {
    height: 1,
    backgroundColor: colors.separator,
    marginInline: space[2],
    opacity: 0.7,
  },
  inboxReplyBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    boxSizing: 'border-box',
    paddingBlock: 2,
    paddingInline: 2,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.label,
  },
  inboxReplyLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  inboxReplyIcon: {
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
  inboxReplyText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  inboxReplyPrefix: {
    color: colors.secondaryLabel,
  },
  inboxReplyTitle: {
    fontWeight: 500,
  },
  inboxReplyClose: {
    flexShrink: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    padding: 2,
    display: 'inline-flex',
    cursor: 'pointer',
    color: { default: colors.secondaryLabel, ':hover': colors.label },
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
    fontSize: text.subheadlineSize,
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
      botAvatarUrl = null,
      onOpenBotSettings,
      isVisible = true,
      syncEnabled = true,
      replyDraft = null,
      onClearReplyDraft,
      onOpenThread,
      onOpenPr,
      onOpenPreview,
      onOpenSession,
      onNavigateSession,
      onFilePathClick,
      onRestoreSession,
      onThreadHostStateChange,
      toolbarContainer,
      toolbarEndSlot,
      headerLeftSlot,
      headerRightSlot,
      headerLeftXstyle,
      headerRightXstyle,
      showWindowDragStrip = false,
      channelView = false,
      hideIdentityHeader = false,
      customEmptyState,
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

    const { members: workspaceMembers, isMultiMember } = useWorkspaceMembers();
    const ensureCloudMachineAwake = useEnsureCloudMachineAwake();
    const { copyTextToClipboard } = useWindowClipboard();

    const streamRef = useRef<BotMessageStreamHandle>(null);
    const inputAreaRef = useRef<SessionChatInputAreaHandle>(null);
    const directDispatchInFlightRef = useRef(false);
    const [inputActionState, setInputActionState] = useState<'ready' | 'dispatching'>('ready');
    // `null` sends to the user's own assistant only; 'multiple' does too, with a hint.
    const [colleagueTargetId, setColleagueTargetId] = useState<string | null>(null);
    const colleagueTargetIdRef = useRef<string | null>(null);
    const [composerTextIsLong, setComposerTextIsLong] = useState(false);
    const [colleagueSendMode, setColleagueSendMode] = useState<ColleagueSendMode>('notify');
    const colleagueSendModeRef = useRef<ColleagueSendMode>('notify');
    colleagueSendModeRef.current = colleagueSendMode;
    const authToken = useAtomValue(authTokenAtom);
    const [connectorSetupRequest, setConnectorSetupRequest] =
      useState<GenuiConnectorSetupRequest | null>(null);
    const [inboxReplyCard, setInboxReplyCard] = useState<BotInboxCardDoc | null>(null);
    const [previewAttachment, setPreviewAttachment] = useState<
      | {
          readonly label: string;
          readonly ref: string;
          readonly kind: 'image';
          readonly image: SessionImagePayload;
        }
      | {
          readonly label: string;
          readonly ref: string;
          readonly kind: 'file';
          readonly file: SessionFilePayload;
        }
      | null
    >(null);
    const [deckState, setDeckState] = useState<{ expanded: boolean; peeking: boolean }>({
      expanded: false,
      peeking: false,
    });
    const footerRef = useRef<HTMLDivElement | null>(null);
    const [footerHeight, setFooterHeight] = useState(148);
    useEffect(() => {
      const node = footerRef.current;
      if (!node || typeof ResizeObserver === 'undefined') return;
      const update = () => setFooterHeight(Math.round(node.getBoundingClientRect().height) || 148);
      update();
      const observer = new ResizeObserver(update);
      observer.observe(node);
      return () => observer.disconnect();
    }, []);
    const handleDeckExpandedChange = useCallback((expanded: boolean, peeking: boolean) => {
      setDeckState((prev) =>
        prev.expanded === expanded && prev.peeking === peeking ? prev : { expanded, peeking }
      );
    }, []);

    useEffect(() => {
      directDispatchInFlightRef.current = false;
      setInputActionState('ready');
      colleagueTargetIdRef.current = null;
      setColleagueTargetId(null);
      setColleagueSendMode('notify');
      setConnectorSetupRequest(null);
      setInboxReplyCard(null);
      setPreviewAttachment(null);
      setDeckState({ expanded: false, peeking: false });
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
    } = useSessionActions();

    const conversationVersion = useConversationVersion(conversationView);
    const { turns: sessionTailHistory, from: sessionTailFrom } = useConversationTail(
      conversationView,
      { extendToLastUserTurn: true }
    );

    const sessionHistoryLength = conversationView?.turnCount ?? 0;
    const isEmptyConversation = sessionDocReady && sessionHistoryLength === 0;
    const conversationConfigSources = useMemo(
      () =>
        conversationView ? collectConversationConfigSources(conversationView, sessionTailFrom) : [],
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [conversationVersion, conversationView, sessionTailFrom]
    );
    const sessionConversationConfig = useMemo(
      () => resolveSessionConversationConfig(conversationConfigSources, sessionDoc?.mq ?? []),
      [conversationConfigSources, sessionDoc?.mq]
    );

    const canManageBot = Boolean(bot && canManageWorkspaceBot(bot, currentUserId));
    const {
      availableCommands,
      committedAgentConfig,
      composerAgent,
      configOptionSelectors,
      configOptionValues,
      modelOptions,
      nativeSteerSupport,
      prepareTurnSend,
      selectConfigOption: handleConfigOptionChange,
      selectedModelId,
      selectModel: handleModelChange,
      sessionMachine,
    } = useBotRunConfig({
      bot,
      machineId: session.machineId,
      agentConfigId: session.agentConfigId,
      session,
      runtime,
      canManage: canManageBot,
      sessionCommands: sessionDoc?.acpRuntimeConfig?.availableCommands,
    });
    const isArchivedSession = session.isArchived === true;
    const composerTarget = composerAgent.target;
    const sessionRateLimits = resolveSessionRateLimits({
      cliType: composerTarget.cliType,
      agentType: composerTarget.agentType,
      agentConfigId: composerTarget.agentConfigId,
      agentConfig: composerTarget.agentConfig,
      machine: sessionMachine,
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
      enabled: isVisible && syncEnabled && canManageBot && !isArchivedSession,
      mode: {
        values: [],
        current: null,
        onSelect: () => {},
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
    const isContextCompacting = useMemo(
      () => isSessionContextCompacting(sessionHistory),
      [sessionHistory]
    );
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
    const interactions = usePendingInteractions({
      runtime,
      machineId: session.machineId,
      sessionId: session.id,
      userId: currentUserId,
      supported:
        !isArchivedSession && (sessionMachine?.protocolCapabilities?.pendingInteractions ?? 0) >= 1,
      holdSupported:
        !isArchivedSession && (sessionMachine?.protocolCapabilities?.pendingInteractions ?? 0) >= 2,
      visible: isVisible,
      connection: sessionMachineOnlineStatus,
      status: liveSessionStatus?.type,
      awaitingUserSince: session.awaitingUserSince,
    });
    const isAwaitingQuestion = interactions
      ? interactions.pending.some((entry) => entry.askQuestionMeta !== null)
      : hasPendingAskUserQuestion(liveSessionStatus ?? undefined, permissionSessionHistory);
    const shouldReplaceComposerWithPermission =
      !isArchivedSession &&
      (interactions
        ? interactions.pending.length > 0
        : hasPendingPermissionRequest(liveSessionStatus ?? undefined, permissionSessionHistory) ||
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
    const contentSyncState = useSessionContentSyncState(session.id, {
      docReady: sessionDocReady,
      historyLength: sessionHistoryLength,
      syncState: sessionDocSyncState,
      knownToHaveMessages: session.lastMessageAt != null,
    });
    const retryContentSync = useCallback(
      async () => runtime?.retrySessionSync?.(session.id, session.machineId),
      [runtime, session.id, session.machineId]
    );

    const historyLive = useHistoryLiveWindow(
      resolveHistoryLiveSync(sessionDocSyncState, browserOnline),
      session.id
    );

    const unreadEntry = useSessionReadReceipts({
      session,
      isVisible,
      isHistoryLive: historyLive.sync === 'live',
      markSessionRead,
      acknowledgeSessionFailure,
    });

    const genuiTurnNotes = useSessionGenuiTurnNotes(session.id);

    const { sendingMessageIds, enqueueInputBlocks, queueInputBlocks } = useSessionSendPipeline({
      sessionId: session.id,
      machineId: session.machineId,
      project: session.project,
      senderUserId: currentUserId ?? session.userId,
      currentUser,
      selectedModeId: null,
      selectedModelId,
      configOptionValues,
      conversationMemory: bot?.memory ?? sessionConversationConfig.memory,
      selectedMcpServerIds: mcpSelection.selectedIds,
      prepareTurnSend,
      captureRunConfigForSend: NOOP_CAPTURE_RUN_CONFIG,
      addSessionHistory,
      pushMessageQueue,
      waitUntilSynced,
      touchSessionActivity,
      requestSessionCancel,
      requestSessionDispatch,
      requestSessionSteer,
      onAnchorMessage: (userTurnId) => {
        streamRef.current?.anchorMessage(userTurnId);
      },
      onClearDispatching: (releaseInFlightLock) => {
        if (releaseInFlightLock) directDispatchInFlightRef.current = false;
        setInputActionState('ready');
      },
      resolveTurnExtras: (inputBlocks) => ({
        prompt: genuiTurnNotes.formatTurnPrompt(extractPromptPreviewFromInputBlocks(inputBlocks)),
      }),
      onTurnAccepted: genuiTurnNotes.markTurnSent,
    });

    const dispatchInputBlocks = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        options?: SessionSendMessageOptions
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

    const isOwnPrimaryBot = isOwnPrimaryBotSession(bot, session.id, pendingSenderUserId);
    const botMentionItems = useBotMentionItems({
      enabled: isOwnPrimaryBot,
      excludeBotId: bot?.id ?? null,
    });
    const handleComposerInputChange = useCallback(
      (value: string) => {
        setComposerTextIsLong(isLongColleagueMessage(value));
        const target = value.includes('@')
          ? resolveColleagueMentionTarget(
              hydrateBotMentionsFromText(value, botMentionItems).mentions,
              botMentionItems
            )
          : null;
        const nextId =
          target?.kind === 'single' ? target.item.value : target ? MULTIPLE_COLLEAGUES : null;
        if (colleagueTargetIdRef.current === nextId) return;
        colleagueTargetIdRef.current = nextId;
        setColleagueTargetId(nextId);
        setColleagueSendMode('notify');
      },
      [botMentionItems]
    );

    const handleSendMessage = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        _agentRole: unknown,
        options?: SessionSendMessageOptions
      ): Promise<boolean> => {
        const mode = colleagueSendModeRef.current;
        const direct =
          isOwnPrimaryBot && mode !== 'assistant'
            ? readDirectColleagueMessage({
                inputBlocks,
                hasAttachments: Boolean(options?.attachments?.length),
                bots: workspaceBots,
                currentUserId: pendingSenderUserId,
                workspaceId,
              })
            : null;
        if (direct?.kind === 'empty') {
          toast.error(t('bot.collab.sendEmpty', 'Add a message to send'));
          return false;
        }
        if (direct && mode !== 'assistant') {
          if (!runtime || !pendingSenderUserId) {
            toast.error(t('bot.collab.sendFailed', 'Failed to send request'));
            return false;
          }
          const { message } = direct;
          try {
            const request = await sendColleagueRequest({
              runtime,
              targetBot: message.targetBot,
              toOwnerName: resolveWorkspaceMemberDisplayName(
                workspaceMembers,
                message.targetBot.ownerUserId
              ),
              kind: mode,
              text: message.text,
              attachments: options?.attachments,
              attachmentBlocks: message.attachmentBlocks,
              token: authToken,
              fromUserId: pendingSenderUserId,
              fromUserName:
                pendingSender?.name?.trim() ||
                resolveWorkspaceMemberDisplayName(workspaceMembers, pendingSenderUserId) ||
                ownDisplayName(currentUser, pendingSenderUserId) ||
                undefined,
              fromSessionId: session.id,
              fromBotId: bot?.id,
            });
            colleagueTargetIdRef.current = null;
            setColleagueTargetId(null);
            setColleagueSendMode('notify');
            // The request is out. Failing here would invite a duplicate send.
            await appendDirectRequestCard({ runtime, request, message }).catch(() => {
              toast.info(
                t(
                  'bot.collab.sentWithoutCard',
                  'Sent. Open the conversation with this colleague to see it.'
                )
              );
            });
            return true;
          } catch (error) {
            toast.error(t('bot.collab.sendFailed', 'Failed to send request'), {
              description: formatBotCollabSendError(error, t),
            });
            return false;
          }
        }
        if (isOwnPrimaryBot && !direct && colleagueTargetIdRef.current) {
          // The bar promised this colleague; never reroute the text without saying so.
          if (mode !== 'assistant' && colleagueTargetIdRef.current !== MULTIPLE_COLLEAGUES) {
            toast.error(t('bot.collab.targetUnavailable', 'This colleague can’t be reached now'));
            return false;
          }
        }
        const targetCard = inboxReplyCard;
        const effectiveOptions: SessionSendMessageOptions | undefined =
          targetCard && !options?.replyTo
            ? {
                ...options,
                replyTo: createBotReplyRef({
                  target: { kind: 'inbox_card', cardId: targetCard.id },
                  author: 'bot',
                  text: targetCard.title,
                }),
              }
            : options;
        const sent = await mcpSelection.send(
          session.id,
          effectiveOptions,
          (mcpServerIds) => dispatchInputBlocks(inputBlocks, { ...effectiveOptions, mcpServerIds }),
          (failed) => {
            reportMcpDefaultsBlocked(
              t,
              failed,
              mcpSelection.retryDefaults,
              () => {
                void dispatchInputBlocks(inputBlocks, {
                  ...effectiveOptions,
                  mcpServerIds: [],
                  skipMcpOnce: true,
                });
              },
              session.id,
              mcpSelection.recoveryGeneration
            );
          }
        );
        if (sent && targetCard && workspaceId) {
          setInboxReplyCard(null);
          const note = extractPromptPreviewFromInputBlocks(inputBlocks).trim();
          if (
            note &&
            targetCard.kind !== 'permission' &&
            targetCard.kind !== 'secret' &&
            targetCard.kind !== 'pr_gate'
          ) {
            void sendBotInboxAction({
              machineId: session.machineId,
              workspaceId: workspaceId as WorkspaceId,
              sessionId: targetCard.sourceSessionId as typeof session.id,
              action: { kind: 'resolve', cardId: targetCard.id, note, notifyAgent: false },
            }).then((result) => {
              if (!result.ok) {
                toast.error(t('inbox.bot.actionFailed', 'Could not update this card'), {
                  description: result.error,
                });
              }
            });
          }
        }
        return sent;
      },
      [
        authToken,
        bot?.id,
        currentUser,
        dispatchInputBlocks,
        inboxReplyCard,
        isOwnPrimaryBot,
        mcpSelection,
        pendingSender,
        pendingSenderUserId,
        runtime,
        session.id,
        session.machineId,
        t,
        workspaceBots,
        workspaceId,
        workspaceMembers,
      ]
    );

    const stopTurnId = interactions?.pending[0]?.turnId ?? activeAssistantTurnId;
    const handleStop = useCallback(async () => {
      if (!stopTurnId) return;
      try {
        await requestSessionCancel(session.id, stopTurnId);
      } catch (error) {
        toast.error(t('sessions.stopError', 'Failed to stop'), {
          description: getErrorMessage(error),
        });
      }
    }, [stopTurnId, requestSessionCancel, session.id, t]);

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

    const runConfigDisabledReason =
      bot && !canManageBot
        ? t('bot.runConfig.ownerOnly', 'Only the Bot owner can change model settings')
        : undefined;

    const colleagueItem =
      isOwnPrimaryBot && colleagueTargetId
        ? (botMentionItems.find(
            (item) => item.isColleaguePrimary && item.value === colleagueTargetId
          ) ?? null)
        : null;
    const collabSendModeBannerNode = colleagueItem ? (
      <BotCollabSendModeBanner
        targetName={colleagueItem.ownerName || colleagueItem.label}
        mode={colleagueSendMode}
        willAttachText={composerTextIsLong}
        onChange={setColleagueSendMode}
      />
    ) : isOwnPrimaryBot && colleagueTargetId === MULTIPLE_COLLEAGUES ? (
      <BotCollabMultipleTargetsHint />
    ) : null;
    const replyBannerNode =
      replyDraft && onClearReplyDraft ? (
        <BotComposerReplyBanner
          reply={replyDraft}
          onClear={onClearReplyDraft}
          onOpenThread={onOpenThread}
        />
      ) : null;
    const sessionAttachmentLookup = useMemo(() => {
      const map = new Map<
        string,
        | { readonly kind: 'image'; readonly label: string; readonly image: SessionImagePayload }
        | { readonly kind: 'file'; readonly label: string; readonly file: SessionFilePayload }
      >();
      const registerImage = (img: SessionImagePayload) => {
        if (!img.imageId) return;
        const label = img.fileName?.trim() || `image:${img.imageId}`;
        map.set(`image:${img.imageId}`, { kind: 'image', label, image: img });
        if (img.localImageId && img.localImageId !== img.imageId) {
          map.set(`image:${img.localImageId}`, { kind: 'image', label, image: img });
        }
      };
      const registerFile = (file: SessionFilePayload) => {
        if (!file.fileId) return;
        const label = file.fileName?.trim() || `file:${file.fileId}`;
        map.set(`file:${file.fileId}`, { kind: 'file', label, file });
      };
      for (const item of streamItems) {
        if (item.type !== 'message') continue;
        for (const content of item.message.items ?? []) {
          if (content.type === 'bot_message') {
            if (Array.isArray(content.images)) {
              for (const img of content.images) registerImage(img);
            }
            if (Array.isArray(content.files)) {
              for (const f of content.files) registerFile(f);
            }
          } else if (content.type === 'image_group' && Array.isArray(content.images)) {
            for (const img of content.images) registerImage(img);
          } else if (content.type === 'file') {
            registerFile(content);
          }
        }
      }
      return map;
    }, [streamItems]);
    const resolvableAttachmentRefs = useMemo(
      () => new Set(sessionAttachmentLookup.keys()),
      [sessionAttachmentLookup]
    );
    const [resolvedAttachmentUrls, setResolvedAttachmentUrls] = useState<
      ReadonlyMap<string, string>
    >(() => new Map());
    useEffect(() => {
      if (!deckState.expanded || !workspaceId || sessionAttachmentLookup.size === 0) return;
      let cancelled = false;
      const createdVideoUrls: string[] = [];
      const next = new Map<string, string>();
      const tasks: Promise<void>[] = [];

      for (const [ref, entry] of sessionAttachmentLookup.entries()) {
        if (entry.kind === 'image') {
          if (!authToken && entry.image.transport !== 'local' && !entry.image.localImageId) {
            continue;
          }
          tasks.push(
            getSessionImageBlobUrl({
              ...entry.image,
              workspaceId: workspaceId as WorkspaceId,
              sessionId: entry.image.storageSessionId ?? session.id,
              attachmentToken:
                runtime?.workspaceId === workspaceId ? runtime.attachmentToken : undefined,
              token: authToken ?? '',
              variant: 'original',
            })
              .then((url) => {
                if (!cancelled) next.set(ref, url);
              })
              .catch(() => {})
          );
        } else if (
          entry.file.mimeType?.toLowerCase().startsWith('video/') ||
          /\.(mp4|webm|mov)$/i.test(entry.file.fileName ?? '')
        ) {
          if (!authToken && !entry.file.encryption) continue;
          tasks.push(
            (async () => {
              const targetSessionId = entry.file.storageSessionId ?? session.id;
              const blob = entry.file.encryption
                ? await protectedAttachmentBlob({
                    workspaceId: workspaceId as WorkspaceId,
                    sessionId: targetSessionId,
                    encryption: entry.file.encryption,
                    attachmentToken:
                      runtime?.workspaceId === workspaceId ? runtime.attachmentToken : undefined,
                  })
                : await fetch(
                    buildSessionFileDownloadUrl(
                      workspaceId as WorkspaceId,
                      targetSessionId,
                      entry.file.fileId
                    ),
                    {
                      headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
                    }
                  ).then((res) => {
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    return res.blob();
                  });
              if (cancelled) return;
              const objectUrl = URL.createObjectURL(blob);
              createdVideoUrls.push(objectUrl);
              next.set(ref, objectUrl);
            })().catch(() => {})
          );
        }
      }

      if (tasks.length === 0) return;
      void Promise.all(tasks).then(() => {
        if (!cancelled) setResolvedAttachmentUrls(new Map(next));
      });
      return () => {
        cancelled = true;
        for (const url of createdVideoUrls) URL.revokeObjectURL(url);
      };
    }, [authToken, deckState.expanded, runtime, session.id, sessionAttachmentLookup, workspaceId]);
    const handleOpenDeckAttachment = useCallback(
      (attachment: { ref: string; label: string }) => {
        const resolved = sessionAttachmentLookup.get(attachment.ref);
        if (!resolved) return false;
        if (resolved.kind === 'image') {
          setPreviewAttachment({
            ref: attachment.ref,
            label: attachment.label || resolved.label,
            kind: 'image',
            image: resolved.image,
          });
        } else {
          setPreviewAttachment({
            ref: attachment.ref,
            label: attachment.label || resolved.label,
            kind: 'file',
            file: resolved.file,
          });
        }
        return true;
      },
      [sessionAttachmentLookup]
    );

    const openBotQuestion = useMemo(
      () => findLatestOpenBotQuestion(streamItems, session.id),
      [session.id, streamItems]
    );
    const questionEyebrowNode = openBotQuestion ? (
      <BotQuestionEyebrow
        key={openBotQuestion.id}
        question={openBotQuestion}
        sessionId={session.id}
      />
    ) : null;
    const inboxReplyBannerNode = inboxReplyCard ? (
      <div data-bot-inbox-reply-target="" {...stylex.props(styles.inboxReplyBanner)}>
        <div {...stylex.props(styles.inboxReplyLeft)}>
          <Inbox size={13} aria-hidden="true" {...stylex.props(styles.inboxReplyIcon)} />
          <span {...stylex.props(styles.inboxReplyText)}>
            <span {...stylex.props(styles.inboxReplyPrefix)}>
              {t('inbox.bot.replyingTo', 'Replying to')}{' '}
            </span>
            <span {...stylex.props(styles.inboxReplyTitle)}>{inboxReplyCard.title}</span>
          </span>
        </div>
        <button
          type="button"
          aria-label={t('inbox.bot.detachReply', 'Detach inbox reply target')}
          onClick={() => setInboxReplyCard(null)}
          {...stylex.props(styles.inboxReplyClose)}
        >
          <CloseIcon size={13} aria-hidden="true" />
        </button>
      </div>
    ) : null;
    const queuedMessagesNode =
      (queueItems.length > 0 || hasPendingQueue) && !shouldReplaceComposerWithPermission ? (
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
      ) : null;
    const desktopTrayQueueNode = !isMobile ? queuedMessagesNode : null;
    const eyebrowParts = [questionEyebrowNode, desktopTrayQueueNode, inboxReplyBannerNode].filter(
      Boolean
    );
    const composerEyebrowNode =
      eyebrowParts.length > 0 ? (
        <div {...stylex.props(styles.eyebrowStack)}>
          {eyebrowParts.map((part, idx) => (
            <div key={idx}>
              {idx > 0 ? <div {...stylex.props(styles.eyebrowDivider)} aria-hidden="true" /> : null}
              {part}
            </div>
          ))}
        </div>
      ) : null;
    const composerBannerNode =
      collabSendModeBannerNode || replyBannerNode ? (
        <>
          {collabSendModeBannerNode}
          {replyBannerNode}
        </>
      ) : null;

    const showInitialSkeleton =
      contentSyncState === 'cold' && sessionHistoryLength === 0 && !sessionDocSynced;

    const connectorTargetBot = useMemo(
      () =>
        findManagedActiveWorkspaceBot(
          workspaceBots,
          connectorSetupRequest?.botId,
          workspaceId as WorkspaceId | undefined,
          currentUserId
        ),
      [connectorSetupRequest?.botId, currentUserId, workspaceBots, workspaceId]
    );
    const connectorTargetMachine = useAtomValue(
      getMachineMetaByIdAtomFamily(connectorTargetBot?.machineId ?? undefined)
    );

    const handleConnectorSetupCompleted = useCallback(
      (event: ConnectorSetupCompletedEvent) => {
        const label = event.remoteBotName
          ? `${event.pluginId} (${event.remoteBotName})`
          : event.pluginId;
        const targetBotNote =
          connectorTargetBot && connectorTargetBot.id !== bot?.id
            ? ` for Bot "${connectorTargetBot.name}" (botId: ${connectorTargetBot.id})`
            : '';
        const prompt =
          event.kind === 'connected'
            ? `Connected ${label}${targetBotNote} (connectionId: ${event.connectionId}).`
            : `Owner paired for ${label}${targetBotNote} (connectionId: ${event.connectionId}).`;
        void dispatchInputBlocks([{ type: 'text', text: prompt }]);
      },
      [bot?.id, connectorTargetBot, dispatchInputBlocks]
    );

    const handleGenuiSendPrompt = useCallback(
      (prompt: string) => {
        void dispatchInputBlocks([{ type: 'text', text: prompt }]);
      },
      [dispatchInputBlocks]
    );

    const handleGenuiFillPrompt = useCallback((text: string) => {
      inputAreaRef.current?.setInputText(text);
      inputAreaRef.current?.focusInput();
    }, []);

    const handleGenuiOpenConnectorSetup = useCallback(
      (request: GenuiConnectorSetupRequest) => {
        if (!canManageBot) {
          toast.error(t('bot.triggers.ownerOnly', 'Only the Bot owner can configure connectors'));
          return;
        }
        if (
          request.botId &&
          !findManagedActiveWorkspaceBot(
            workspaceBots,
            request.botId,
            workspaceId as WorkspaceId | undefined,
            currentUserId
          )
        ) {
          toast.error(
            t(
              'bot.triggers.targetBotUnavailable',
              'Target Bot is not available or not owned by you'
            )
          );
          return;
        }
        setConnectorSetupRequest(request);
      },
      [canManageBot, currentUserId, t, workspaceBots, workspaceId]
    );

    const genuiHost = useSessionGenuiHost(genuiTurnNotes, {
      workspaceId,
      currentUserId: currentUserId ?? session.userId,
      isArchivedSession,
      sendPrompt: handleGenuiSendPrompt,
      fillPrompt: handleGenuiFillPrompt,
      copyText: copyTextToClipboard,
      onNavigateSession,
      openConnectorSetup: handleGenuiOpenConnectorSetup,
    });

    return (
      <SessionLinkProvider enabled={Boolean(onNavigateSession)}>
        {toolbarContainer
          ? createPortal(
              <div {...stylex.props(styles.toolbarRow)}>{toolbarEndSlot}</div>,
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
            {bot && workspaceId ? (
              <BotNeedsYouDeck
                botId={bot.id}
                botSessionId={session.id}
                botName={bot.name}
                avatarUrl={botAvatarUrl}
                workspaceId={workspaceId as WorkspaceId}
                machineId={session.machineId}
                bottomOffset={footerHeight + 12}
                headerLeftSlot={headerLeftSlot}
                headerRightSlot={headerRightSlot}
                headerLeftXstyle={headerLeftXstyle}
                headerRightXstyle={headerRightXstyle}
                showWindowDragStrip={showWindowDragStrip && !hideIdentityHeader}
                hideIdentityHeader={isMobile || hideIdentityHeader}
                onOpenBotSettings={onOpenBotSettings}
                onExpandedChange={handleDeckExpandedChange}
                onScrimWheel={(deltaX, deltaY) => streamRef.current?.scrollBy(deltaX, deltaY)}
                onOpenPr={onOpenPr}
                onOpenPreview={onOpenPreview}
                onOpenSession={onOpenSession}
                onFixConflicts={(prUrl, prTitle) => {
                  inputAreaRef.current?.setInputText(
                    `Please rebase and resolve merge conflicts on ${prTitle ? `"${prTitle}" ` : ''}(${prUrl}), then re-run checks.`
                  );
                  inputAreaRef.current?.focusInput();
                }}
                onReplyInChat={(card) => {
                  setInboxReplyCard(card);
                  inputAreaRef.current?.focusInput();
                }}
                onOpenAttachment={handleOpenDeckAttachment}
                resolvableAttachmentRefs={resolvableAttachmentRefs}
                resolvedAttachmentUrls={resolvedAttachmentUrls}
              />
            ) : null}
            <BotCollabApprovalBanner bot={bot} />
            <div
              {...stylex.props(
                styles.messageArea,
                deckState.expanded && !deckState.peeking && styles.messageAreaBlurred
              )}
              style={
                bot && !isMobile && !hideIdentityHeader
                  ? ({ '--conversation-top-inset': '96px' } as React.CSSProperties)
                  : undefined
              }
            >
              <ErrorBoundary
                name="BotMessageStream"
                variant="section"
                resetKeys={[session.id]}
                fallbackRender={(props) => <MessageListErrorFallback {...props} />}
              >
                {showInitialSkeleton ? (
                  <ConversationSkeleton />
                ) : contentSyncState === 'failed' && sessionHistoryLength === 0 ? (
                  <ConversationLoadFailed onRetry={retryContentSync} />
                ) : (
                  <SessionGenuiProvider host={genuiHost} includeSurfaceScope>
                    <MessageSendStatusContext.Provider value={sendingMessageIds}>
                      <BotMessageStream
                        key={session.id}
                        ref={streamRef}
                        sessionId={session.id}
                        items={streamItems}
                        initialWindowReady={initialWindowReady}
                        showSenderIdentity={isMultiMember || channelView}
                        messageLayout={channelView ? 'rows' : 'bubbles'}
                        isVisible={isVisible}
                        unreadEntry={unreadEntry}
                        xstyle={styles.stream}
                        emptyState={
                          customEmptyState ??
                          (botProfile ? (
                            <BotConversationEmptyState profile={botProfile} />
                          ) : undefined)
                        }
                        trailingContent={pendingMessages.trailingContent}
                        localUserMessages={pendingMessages.localUserMessages}
                        onNavigateSession={onNavigateSession}
                        onFilePathClick={onFilePathClick}
                        onVisibleTurnRangeChange={onVisibleTurnRangeChange}
                        conversationFontSize={conversationFontSize}
                        agentActivityLabel={agentActivityLabel}
                        agentActivityTone={agentActivityTone}
                      />
                    </MessageSendStatusContext.Provider>
                  </SessionGenuiProvider>
                )}
              </ErrorBoundary>
            </div>

            <div ref={footerRef} {...stylex.props(styles.footer)}>
              <FloatingPermissionRequest
                onRespond={() => {
                  void ensureCloudMachineAwake(session.machineId, { reason: 'send' });
                }}
                onRecoveredDraft={(text) => {
                  const restoredDraft = {
                    text,
                    mentions: [],
                    images: [],
                    files: [],
                    commentReferences: [],
                    visualAnnotationReferences: [],
                  };
                  const applied = inputAreaRef.current
                    ? inputAreaRef.current.restorePendingSendDraft(restoredDraft)
                    : false;
                  if (!applied) {
                    restorePendingSendDraftToSessionCaches(session.id, restoredDraft);
                  }
                  toast.info(
                    t(
                      'sessions.askQuestion.draftRecovered',
                      'Question closed — your typed text was moved to the message box.'
                    )
                  );
                }}
                liftAboveKeyboard={isMobile}
                sessionId={session.id}
                sessionStatus={liveSessionStatus ?? undefined}
                interactions={interactions}
                sessionHistory={permissionSessionHistory}
                onStop={() => {
                  void handleStop();
                }}
              />

              {statusStripState !== null ||
              sessionMachineOnlineStatus === 'offline' ||
              contentSyncState === 'catching-up' ||
              (isMobile && Boolean(queuedMessagesNode)) ? (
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
                  queue={isMobile ? (queuedMessagesNode ?? undefined) : undefined}
                />
              ) : null}

              {!shouldReplaceComposerWithPermission ? (
                <SessionChatInputArea
                  ref={inputAreaRef}
                  session={session}
                  botMentionScope={isOwnPrimaryBot ? 'all' : 'direct'}
                  excludeBotId={bot?.id ?? null}
                  isVisible={isVisible}
                  sessionLocalProjectRootPath={null}
                  isMachineRemoved={isMachineRemoved}
                  isAgentBusy={isAgentBusy}
                  canStopAgent={activeAssistantTurnId != null}
                  isDark={isDark}
                  isEmptyConversation={isEmptyConversation}
                  selectedModelId={selectedModelId}
                  disableAgentRole
                  runConfigDisabledReason={runConfigDisabledReason}
                  modelOptions={modelOptions}
                  rateLimits={sessionRateLimits}
                  quotaConfig={committedAgentConfig}
                  isContextCompacting={isContextCompacting}
                  configOptionSelectors={configOptionSelectors}
                  configOptionValues={configOptionValues}
                  availableCommands={availableCommands}
                  commandsEnabled={isVisible}
                  mcp={mcpSelection.menu}
                  mcpSelectionReady={mcpSelection.ready}
                  mcpDefaultsFailed={mcpSelection.defaultsFailed}
                  onRetryMcpDefaults={mcpSelection.retryDefaults}
                  hideTopSpacer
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
                  onInputValueChange={isOwnPrimaryBot ? handleComposerInputChange : undefined}
                  eyebrow={composerEyebrowNode}
                  replyBanner={composerBannerNode}
                  replyTo={replyDraft}
                  onReplySubmitted={onClearReplyDraft}
                />
              ) : null}
            </div>
          </div>
        </SessionConversationPage>
        {canManageBot &&
        !isArchivedSession &&
        workspaceId &&
        connectorSetupRequest &&
        (!connectorSetupRequest.botId || connectorTargetBot) ? (
          <ConnectorSetupDialog
            key={`${connectorSetupRequest.botId ?? ''}:${connectorSetupRequest.pluginId}:${connectorSetupRequest.mode}:${connectorSetupRequest.connectionId ?? ''}`}
            request={connectorSetupRequest}
            coordinatorSessionId={
              connectorTargetBot ? connectorTargetBot.activeSessionId : session.id
            }
            machineId={connectorTargetBot ? connectorTargetBot.machineId : session.machineId}
            workspaceId={workspaceId as WorkspaceId}
            botName={
              connectorTargetBot
                ? connectorTargetBot.name
                : botProfile?.name || bot?.name || session.title || 'Bot'
            }
            machineName={
              connectorTargetBot
                ? connectorTargetMachine?.name || connectorTargetBot.machineId
                : sessionMachine?.name || session.machineId
            }
            onClose={() =>
              setConnectorSetupRequest((current) =>
                current === connectorSetupRequest ? null : current
              )
            }
            onSetupCompleted={handleConnectorSetupCompleted}
            onOpenSession={
              onNavigateSession ? (sessionId) => onNavigateSession({ sessionId }) : undefined
            }
          />
        ) : null}
        {previewAttachment ? (
          <Dialog.Root
            open
            onOpenChange={(open) => {
              if (!open) setPreviewAttachment(null);
            }}
          >
            <Dialog.Content
              padding="none"
              gap="none"
              style={{ width: 'min(80vw, 960px)', maxHeight: '85vh' }}
            >
              <Dialog.Header>
                <Dialog.Title>{previewAttachment.label}</Dialog.Title>
              </Dialog.Header>
              <div style={{ padding: 16, overflow: 'auto', maxHeight: 'calc(85vh - 64px)' }}>
                {previewAttachment.kind === 'image' ? (
                  <ImageGroupBubble
                    content={{ type: 'image_group', images: [previewAttachment.image] }}
                    sessionId={session.id}
                    messageId={`deck-preview:${previewAttachment.ref}`}
                    itemIndex={0}
                    align="start"
                  />
                ) : (
                  <SessionFileGroup
                    files={[previewAttachment.file]}
                    sessionId={session.id}
                    align="start"
                  />
                )}
              </div>
            </Dialog.Content>
          </Dialog.Root>
        ) : null}
      </SessionLinkProvider>
    );
  })
);

BotChatSurface.displayName = 'BotChatSurface';
