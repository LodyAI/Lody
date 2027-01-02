import * as stylex from '@stylexjs/stylex';
import {
  canAccessBotChat,
  canAccessBotSessionForUser,
  canDirectChatWorkspaceBot,
  canManageWorkspaceBot,
  canReadWorkspaceBot,
  canRenameBotChat,
  DEFAULT_BOT_NAME,
  formatBotChatDisplayTitle,
  getSessionRoomId,
  isLodyMemoryBinding,
  parseBotAnchorId,
  parseBrowserAddress,
  type BotId,
  type BotReplyRef,
  type SessionId,
  type SessionMeta,
  type SessionPullRequestView,
  type WorkspaceBot,
} from '@lody/shared';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { Button } from '@lody/ui/button';
import { Drawer } from '@lody/ui/drawer';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useRouter } from '@tanstack/react-router';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  Brain,
  ChevronRight,
  Hash,
  Inbox,
  Kanban,
  Lock,
  Menu,
  MessageSquare,
  PanelRight,
  Settings,
  ShieldCheck,
  SquareArrowOutUpRight,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  mainPageAtWindowEdgeAtom,
  prLinkOpenDestinationAtom,
  showNavigationSidebarAtom,
} from '@/atoms';
import { docMetaCacheReadyAtom, sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { toggleMobileDrawerAtom } from '@/atoms/ui';
import { parseGitHubReferenceUrl } from '@/components/ai-gui/github-reference-link';
import { PrLinkProvider } from '@/components/ai-gui/pr-link-context';
import { MemoryRepoBrowser } from '@/components/memory/memory-repo-browser';
import {
  DesktopSessionDetailLayout,
  useDesktopConversationHeaderStyle,
} from '@/components/sessions/desktop-session-detail-layout';
import { PrTabContainer } from '@/components/sessions/pr-tab-container';
import { SessionBrowserPanel } from '@/components/sessions/session-browser-panel';
import { SessionIosSimulatorPanel } from '@/components/sessions/ios-simulator/session-ios-simulator-panel';
import {
  botNeedsYouDeckSelectionAtom,
  resolveBotInboxCardBucket,
  type BotDeckPreviewTarget,
} from './bot-needs-you-deck';
import { useBotInboxCards } from '@/hooks/use-bot-inbox-cards';
import {
  SessionChatInterface,
  type SessionChatInterfaceHandle,
} from '@/components/sessions/session-chat-interface';
import {
  SessionSidePanelTabBar,
  type SessionSidePanelTabItem,
} from '@/components/sessions/session-side-panel-tab-bar';
import { SidebarHistoryControls } from '@/components/sidebar-history-controls';
import {
  useEffectiveOnlineMachineIds,
  useMachineOnlineStatus,
} from '@/hooks/use-machine-online-status';
import {
  createBotMemoryRepo,
  resolveMemoryRepoTargetMachineId,
  useMemoryRepos,
} from '@/hooks/use-memory-catalog';
import { useIsMobile } from '@/hooks/use-mobile';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useResolvedMachineMeta } from '@/hooks/use-resolved-machine-meta';
import { useSessionActions } from '@/hooks/use-session-actions';
import {
  resolveBotAvatarUrl,
  useWorkspaceBotActions,
  useWorkspaceBotById,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { toast } from '@/lib/toast';
import { useMacWindowControlsOverPage } from '@/hooks/use-mac-window-controls';
import { getPublicBrowserBridge } from '@/lib/electron-ipc-client';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import {
  RAIL_HEADER_STYLE,
  useMacTrafficLightRowPadStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';
import { BotConversationLinks } from './bot-conversation-links';
import { ColleagueBotChat } from './colleague-bot-chat';
import {
  BotChatSurface,
  type BotChatSurfaceHandle,
  type BotThreadHostState,
} from './bot-chat-surface';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import { readBotReplyDraft, writeBotReplyDraft } from './bot-composer-draft';
import { BotConversationProvider } from './bot-conversation';
import {
  formatExternalUrlTabLabel,
  OwnedUrlViewer,
  usePanelSessionMetas,
  usePanelSessionRealMetaIds,
} from './bot-side-panel';
import { useBotPanelSessionActions } from './bot-panel-session-actions';
import {
  BOT_CONNECTORS_PANEL_TAB_ID,
  BOT_MEMORY_PANEL_TAB_ID,
  BOT_TASK_BOARD_PANEL_TAB_ID,
  botSidePanelKey,
  botSidePanelsAtom,
  closeBotPanelTab,
  getPanelSessionTabId,
  openBotPanelThread,
  openBotPanelViewer,
  parsePanelSessionTabId,
  renameBotPanelViewer,
  resolveBotSidePanelState,
  updateBotSidePanelAtom,
  type BotSidePanelState,
  type BotViewerTab,
} from './bot-side-panel-state';
import { getBotThreadPanelTabId, parseBotThreadPanelTabId } from './bot-thread-model';
import { ConnectedBotThreadPanel } from './bot-thread-panel';
import { BotConnectorsPanel } from './bot-triggers-panel';
import { BotSessionTopBar, BotSidebarAvatar } from './lody-bot-icon';
import { SessionFileContentView } from '@/components/sessions/session-file-content-view';
import { BotTaskBoard } from './bot-task-board';
import { SpecialistBotDialog } from './specialist-bot-dialog';
import {
  BotChatAvatarStack,
  BotChatEmptyChannelView,
  type BotChatMemberInfo,
} from './bot-chats-panel';
import {
  botActiveThreadAtom,
  botChannelTabByChatIdAtom,
  botChatSettingsRequestAtom,
  botChatThreadsByChatIdAtom,
  botOpenThreadRequestAtom,
  useBotChats,
  type BotChatThreadSummary,
} from './use-bot-chats';
import { getTextContentFromMessageItems } from './bot-stream-model';

const styles = stylex.create({
  rootFill: {
    height: '100%',
    width: '100%',
    minHeight: 0,
    minWidth: 0,
  },
  absoluteFill: {
    position: 'absolute',
    inset: 0,
    minHeight: 0,
    minWidth: 0,
  },
  hidden: {
    display: 'none',
  },
  conversationContainment: {
    contain: 'layout style',
  },
  mobileHeader: {
    height: 44,
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  topBarMacInset: {
    paddingInlineStart: 72,
  },
  sidePanelShell: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    width: '100%',
    minWidth: 0,
    minHeight: 0,
    backgroundColor: colors.background,
    borderInlineStartWidth: 'var(--lody-pane-divider-width, 0.5px)',
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.separator,
  },
  taskTabBar: { backgroundColor: colors.secondaryBackground },
  sidePanelBody: {
    position: 'relative',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  centerState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    height: '100%',
    width: '100%',
    padding: space[6],
    textAlign: 'center',
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
  },
  centerTitle: {
    color: colors.label,
    fontSize: text.headlineSize,
    fontWeight: 600,
  },
  revokedIconTile: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 44,
    height: 44,
    borderRadius: radius.full,
    backgroundColor: colors.wellBackground,
    color: colors.secondaryLabel,
  },
  mobileShell: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    width: '100%',
    minHeight: 0,
    minWidth: 0,
    backgroundColor: colors.background,
  },
  mobileBody: {
    position: 'relative',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  mobileDrawerContent: {
    height: '85dvh',
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
  },
  mobileDrawerTabs: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[2],
    paddingInline: space[3],
    borderBottomWidth: '0.5px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    flexShrink: 0,
  },
  mobileDrawerBody: {
    position: 'relative',
    flex: 1,
    minHeight: 0,
  },
  panelToolbarHost: {
    display: 'inline-flex',
    alignItems: 'center',
  },
  panelSessionActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
  },
  channelShell: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    width: '100%',
    minHeight: 0,
    minWidth: 0,
    backgroundColor: colors.background,
  },
  channelHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minHeight: 44,
    paddingInline: space[3],
    flexShrink: 0,
  },
  channelBreadcrumb: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    minWidth: 0,
    flex: 1,
    overflow: 'hidden',
  },
  channelCrumbBtn: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    height: 28,
    paddingInline: 8,
    borderRadius: radius.small,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
    minWidth: 0,
    maxWidth: 220,
    ':hover': {
      backgroundColor: colors.secondaryBackground,
    },
  },
  channelCrumbStrong: {
    fontWeight: 500,
  },
  channelCrumbText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  channelCrumbSep: {
    color: colors.tertiaryLabel,
    flexShrink: 0,
  },
  channelHeaderRight: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
  },
  channelNeedsYouPill: {
    appearance: 'none',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
    color: colors.label,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    height: 26,
    paddingInline: 10,
    borderRadius: radius.full,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    fontWeight: 500,
    ':hover': {
      backgroundColor: colors.elevatedBackground,
    },
  },
  channelNeedsYouDot: {
    width: 7,
    height: 7,
    borderRadius: radius.full,
    backgroundColor: colors.warning,
    flexShrink: 0,
  },
  channelBotSettingsBtn: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    position: 'relative',
    width: 28,
    height: 28,
    borderRadius: radius.small,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    ':hover': {
      backgroundColor: colors.secondaryBackground,
    },
  },
  channelBotGearBadge: {
    position: 'absolute',
    right: 1,
    bottom: 1,
    width: 13,
    height: 13,
    borderRadius: radius.full,
    backgroundColor: colors.background,
    color: colors.secondaryLabel,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  channelTabsBar: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[3],
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    flexShrink: 0,
  },
  channelTabBtn: {
    appearance: 'none',
    borderWidth: 0,
    borderBottomWidth: 2,
    borderBottomStyle: 'solid',
    borderBottomColor: 'transparent',
    backgroundColor: 'transparent',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    paddingBlock: 8,
    paddingInline: 8,
    marginBottom: -1,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
    ':hover': {
      color: colors.label,
    },
  },
  channelTabBtnActive: {
    color: colors.label,
    borderBottomColor: colors.label,
  },
  channelBody: {
    position: 'relative',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
  },
});

function BotAccessGate({
  testId,
  icon,
  title,
  description,
  actionLabel,
  onAction,
}: {
  testId?: string;
  icon?: ReactNode;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div {...stylex.props(styles.centerState)} data-testid={testId}>
      {icon ? <span {...stylex.props(styles.revokedIconTile)}>{icon}</span> : null}
      <div {...stylex.props(styles.centerTitle)}>{title}</div>
      <div>{description}</div>
      {actionLabel && onAction ? (
        <Button variant="primary" size="small" onClick={onAction}>
          {actionLabel}
        </Button>
      ) : null}
    </div>
  );
}

function BotPreviewViewerTab({
  tab,
  fallbackSession,
  active,
  className,
}: {
  tab: Extract<BotViewerTab, { type: 'preview' }>;
  fallbackSession: SessionMeta | null;
  active: boolean;
  className?: string;
}) {
  const targetSession = useAtomValue(sessionMetaAtomFamily(tab.sessionId)) ?? fallbackSession;
  const urlNavigationRequest = useMemo(
    () => (tab.url ? { id: 1, url: tab.url, fromPage: false } : null),
    [tab.url]
  );
  if (!targetSession) return null;
  if (tab.previewKind === 'ios_simulator') {
    return (
      <SessionIosSimulatorPanel
        session={targetSession}
        platform="ios"
        active={active}
        autoAttachExisting
      />
    );
  }
  return (
    <SessionBrowserPanel
      session={targetSession}
      active={active}
      urlNavigationRequest={urlNavigationRequest}
      className={className}
    />
  );
}

interface BotDetailProps {
  /** First-class `BotId` from `/$workspaceName/bots/$botId` (also falls back to `activeSessionId`). */
  botId: BotId | string;
  /** Optional group chat / channel ID from `?chatId=<id>`. */
  chatId?: string;
}

export function BotDetail({ botId, chatId }: BotDetailProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const isMobile = useIsMobile();
  const toggleMobileSidebar = useSetAtom(toggleMobileDrawerAtom);
  const { openSettings } = useOpenSettings();
  const { restoreSession } = useSessionActions();
  const { cards: inboxCards } = useBotInboxCards({ enabled: true });
  const setDeckSelection = useSetAtom(botNeedsYouDeckSelectionAtom);
  const { members } = useWorkspaceMembers();
  const currentUserId = useWorkspaceLocalAccountId();

  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const prLinkOpenDestination = useAtomValue(prLinkOpenDestinationAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const effectiveOnlineMachineIds = useEffectiveOnlineMachineIds();
  const metaCacheReady = useAtomValue(docMetaCacheReadyAtom);
  const {
    loaded: botsCatalogLoaded,
    primaryBot: ownPrimaryBot,
    avatarsByBotId,
  } = useWorkspaceBotsCatalog();
  const { upsert: upsertBot } = useWorkspaceBotActions();
  const { repos: memoryRepos } = useMemoryRepos();
  const [creatingBotMemory, setCreatingBotMemory] = useState(false);
  const bot = useWorkspaceBotById(botId);
  const botAvatarUrl = resolveBotAvatarUrl(bot, avatarsByBotId);
  const isOwner = bot ? canManageWorkspaceBot(bot, currentUserId) : false;
  const botMemoryId = isLodyMemoryBinding(bot?.memory) ? bot.memory.memoryId : null;
  const botMemoryRepo = useMemo(
    () => (botMemoryId ? (memoryRepos.find((repo) => repo.id === botMemoryId) ?? null) : null),
    [botMemoryId, memoryRepos]
  );
  const showMemoryTab = Boolean(bot && !bot.isArchived && (isOwner || botMemoryRepo));
  const memoryTargetMachineId = useMemo(
    () =>
      botMemoryRepo
        ? resolveMemoryRepoTargetMachineId(botMemoryRepo, {
            localMachineId,
            preferredMachineId: bot?.machineId ?? null,
            onlineMachineIds: effectiveOnlineMachineIds,
          })
        : null,
    [bot?.machineId, botMemoryRepo, effectiveOnlineMachineIds, localMachineId]
  );
  const memoryTargetMachineStatus = useMachineOnlineStatus(memoryTargetMachineId);
  const memoryTargetMachineOnline =
    memoryTargetMachineId !== null &&
    (memoryTargetMachineId === localMachineId || memoryTargetMachineStatus !== 'offline');
  const memoryTargetMachineMeta = useAtomValue(
    getMachineMetaByIdAtomFamily(memoryTargetMachineId ?? undefined)
  );
  const memoryTargetMachineLabel =
    memoryTargetMachineMeta?.name?.trim() || memoryTargetMachineId || undefined;
  const canDiscoverBot = bot ? canReadWorkspaceBot(bot, currentUserId) : false;
  const canDirectChatBot = bot ? canDirectChatWorkspaceBot(bot, currentUserId) : false;
  const ownerDisplayName = useMemo(
    () =>
      bot && !isOwner
        ? (resolveWorkspaceMemberDisplayName(members, bot.ownerUserId) ?? null)
        : null,
    [bot, isOwner, members]
  );

  const botsById = useMemo(() => {
    const map = new Map<BotId, WorkspaceBot>();
    if (bot) map.set(bot.id, bot);
    return map;
  }, [bot]);
  const botChatsState = useBotChats({
    currentUserId,
    botsById,
    enabled: Boolean(bot),
  });
  const isChannelView = botChatsState.layout === 'rows';
  const [channelTabByChatId, setChannelTabByChatId] = useAtom(botChannelTabByChatIdAtom);
  const setThreadsByChatId = useSetAtom(botChatThreadsByChatIdAtom);
  const setActiveThreadAtom = useSetAtom(botActiveThreadAtom);
  const [openThreadRequest, setOpenThreadRequest] = useAtom(botOpenThreadRequestAtom);
  const setChatSettingsRequest = useSetAtom(botChatSettingsRequestAtom);
  const activeGroupChat = useMemo(
    () =>
      chatId && bot
        ? (botChatsState.chats.find((c) => c.chatId === chatId && c.botId === bot.id) ?? null)
        : null,
    [bot, botChatsState.chats, chatId]
  );
  const effectiveChatId = activeGroupChat ? activeGroupChat.chatId : bot ? `main:${bot.id}` : '';
  const channelActiveTab = effectiveChatId
    ? (channelTabByChatId[effectiveChatId] ?? 'chat')
    : 'chat';
  const setChannelActiveTab = useCallback(
    (next: 'chat' | 'tasks') => {
      if (!effectiveChatId) return;
      setChannelTabByChatId((prev) => ({ ...prev, [effectiveChatId]: next }));
    },
    [effectiveChatId, setChannelTabByChatId]
  );
  const canAccessActiveGroupChat = Boolean(
    activeGroupChat && bot && canAccessBotChat(activeGroupChat, bot, currentUserId)
  );
  const botSessionId = (
    canAccessActiveGroupChat && activeGroupChat
      ? activeGroupChat.sessionId
      : bot && canDirectChatBot
        ? bot.activeSessionId
        : ''
  ) as SessionId;
  const activeSession = useAtomValue(
    sessionMetaAtomFamily(botSessionId ? getSessionRoomId(botSessionId) : '')
  );
  const { machine: sessionMachine } = useResolvedMachineMeta(
    bot?.machineId ?? activeSession?.machineId
  );
  const isLeftSidebarHidden = useAtomValue(mainPageAtWindowEdgeAtom);
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);

  const hasMacOSTitlebarInset = useMacWindowControlsOverPage();
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const headerStyle = useDesktopConversationHeaderStyle();
  const macTrafficLightRowPadStyle = useMacTrafficLightRowPadStyle({
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });
  const windowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle();
  const botChatRef = useRef<BotChatSurfaceHandle | null>(null);
  const childChatRefsMap = useRef<Map<string, SessionChatInterfaceHandle | null>>(new Map());
  const pendingChildPrefillRef = useRef<Map<string, string>>(new Map());

  const [toolbarContainer, setToolbarContainer] = useState<HTMLElement | null>(null);
  const [panelSessionMenuContainer, setPanelSessionMenuContainer] = useState<HTMLElement | null>(
    null
  );
  const [specialistSettingsOpen, setSpecialistSettingsOpen] = useState(false);

  // Right side panel: each Bot keeps its own tabs. A narrow surface starts on chat.
  const panelKey = botSidePanelKey(currentWorkspaceId ?? '', bot?.id ?? botId);
  const storedPanel = useAtomValue(botSidePanelsAtom).get(panelKey);
  const {
    activeTabId: activePanelTabId,
    open: isDesktopPanelOpen,
    sessionIds: panelSessionIds,
    threads: openedThreadTabs,
    viewers: viewerTabs,
  } = useMemo(
    () => resolveBotSidePanelState(storedPanel, botSessionId),
    [botSessionId, storedPanel]
  );
  const updateStoredPanel = useSetAtom(updateBotSidePanelAtom);
  const updatePanel = useCallback(
    (update: (state: BotSidePanelState) => BotSidePanelState) =>
      updateStoredPanel({ key: panelKey, conversationId: botSessionId, update }),
    [botSessionId, panelKey, updateStoredPanel]
  );
  // Measure the card after navigation, pinned Today and the window rim. A
  // readable conversation (400px) and the 280px panel must both fit.
  const [narrowCard, setNarrowCard] = useState(false);
  const observeCard = useCallback((card: HTMLDivElement | null) => {
    if (!card) return;
    const measure = () => setNarrowCard(card.clientWidth < 680);
    measure();
    return observeResizeOnAnimationFrame(card, measure);
  }, []);
  const overlayPanel = isMobile || narrowCard;
  const [overlayOpen, setOverlayOpen] = useState(false);
  const isPanelOpen = overlayPanel ? overlayOpen : isDesktopPanelOpen;
  const revealOverlay = useCallback(() => {
    if (overlayPanel) setOverlayOpen(true);
  }, [overlayPanel]);
  const setActivePanelTabId = useCallback(
    (activeTabId: string) => updatePanel((state) => ({ ...state, activeTabId, open: true })),
    [updatePanel]
  );
  const [panelRestoreSeq, setPanelRestoreSeq] = useState(0);
  const [previousOverlay, setPreviousOverlay] = useState(overlayPanel);
  if (previousOverlay !== overlayPanel) {
    setPreviousOverlay(overlayPanel);
    setOverlayOpen(false);
    setPanelRestoreSeq((seq) => seq + 1);
  }
  // Remembered tabs load when first shown, not all at once on entering the Bot.
  const [shownPanel, setShownPanel] = useState<{ key: string; tabIds: ReadonlySet<string> }>(
    () => ({ key: panelKey, tabIds: new Set([activePanelTabId]) })
  );
  if (shownPanel.key !== panelKey) {
    setShownPanel({ key: panelKey, tabIds: new Set([activePanelTabId]) });
    setPanelRestoreSeq((seq) => seq + 1);
    setOverlayOpen(false);
  } else if (!shownPanel.tabIds.has(activePanelTabId)) {
    setShownPanel({ key: panelKey, tabIds: new Set([...shownPanel.tabIds, activePanelTabId]) });
  }

  // Reply draft + thread host state
  const replyScope =
    currentWorkspaceId && botSessionId ? `${currentWorkspaceId}:${botSessionId}` : null;
  const [replyDraft, setReplyDraft] = useState<BotReplyRef | null>(() =>
    botSessionId ? readBotReplyDraft(currentWorkspaceId, botSessionId) : null
  );
  const [hydratedReplyScope, setHydratedReplyScope] = useState<string | null>(replyScope);
  const [threadHostState, setThreadHostState] = useState<BotThreadHostState | null>(null);

  // Reset per-conversation local state when switching between Bots
  const [stateBotId, setStateBotId] = useState<SessionId>(botSessionId);
  if (stateBotId !== botSessionId) {
    setStateBotId(botSessionId);
    setThreadHostState(null);
    setHydratedReplyScope(replyScope);
    setReplyDraft(botSessionId ? readBotReplyDraft(currentWorkspaceId, botSessionId) : null);
  } else if (replyScope && hydratedReplyScope !== replyScope) {
    setHydratedReplyScope(replyScope);
    if (!replyDraft && botSessionId) {
      const restored = readBotReplyDraft(currentWorkspaceId, botSessionId);
      if (restored) setReplyDraft(restored);
    }
  }

  useEffect(() => {
    pendingChildPrefillRef.current.clear();
  }, [botSessionId]);

  const panelSessions = usePanelSessionMetas(panelSessionIds);
  const realPanelSessionIds = usePanelSessionRealMetaIds(panelSessionIds);
  const activePanelSessionId = parsePanelSessionTabId(activePanelTabId);
  const activePanelSession: SessionMeta | null = activePanelSessionId
    ? (panelSessions.find((s) => s.id === activePanelSessionId) ?? null)
    : null;
  const activeThreadRootId = parseBotThreadPanelTabId(activePanelTabId);
  const activeViewerTab = viewerTabs.find((tab) => tab.id === activePanelTabId) ?? null;

  // Publish live reply threads for this chat/channel so the Channel View sidebar
  // displays real folded thread trees under `# Main chat` and custom `# channels`.
  useEffect(() => {
    if (!effectiveChatId || !threadHostState) return;
    const { threadIndex, conversationView } = threadHostState;
    const summaries: BotChatThreadSummary[] = [];
    for (const [rootId, turnIds] of threadIndex.turnIdsByRootId.entries()) {
      const parsed = parseBotAnchorId(rootId);
      let label = '';
      if (parsed && parsed.kind !== 'inbox_card' && conversationView) {
        const rootIdx = conversationView.indexOf(parsed.turnId);
        const rootTurn = rootIdx >= 0 ? conversationView.turn(rootIdx) : undefined;
        if (rootTurn?.items) {
          if (parsed.kind === 'bot_bubble') {
            const bubble = rootTurn.items.find(
              (item) => item.type === 'bot_message' && item.id === parsed.bubbleId
            );
            if (bubble && bubble.type === 'bot_message') {
              label = bubble.body.trim();
            }
          }
          if (!label) {
            label = getTextContentFromMessageItems(rootTurn.items).trim();
          }
        }
      }
      let lastActivityTs = 0;
      if (conversationView) {
        for (const tid of turnIds) {
          const idx = conversationView.indexOf(tid);
          const turn = idx >= 0 ? conversationView.turn(idx) : undefined;
          const parsedTs = turn?.timestamp ? Date.parse(turn.timestamp) : 0;
          if (Number.isFinite(parsedTs) && parsedTs > lastActivityTs) {
            lastActivityTs = parsedTs;
          }
        }
      }
      const cleanLabel = label.replace(/\s+/gu, ' ').slice(0, 64);
      summaries.push({
        id: rootId,
        label: cleanLabel || t('chats.thread', 'Thread'),
        ...(lastActivityTs > 0 ? { lastActivityTs } : {}),
      });
    }
    summaries.sort((a, b) => (b.lastActivityTs ?? 0) - (a.lastActivityTs ?? 0));
    setThreadsByChatId((prev) => {
      const next = new Map(prev);
      next.set(effectiveChatId, summaries);
      return next;
    });
  }, [effectiveChatId, setThreadsByChatId, t, threadHostState]);

  useEffect(() => {
    setActiveThreadAtom(
      effectiveChatId && isPanelOpen && activeThreadRootId
        ? { chatId: effectiveChatId, threadRootId: activeThreadRootId }
        : null
    );
    return () => setActiveThreadAtom(null);
  }, [activeThreadRootId, effectiveChatId, isPanelOpen, setActiveThreadAtom]);

  useEffect(() => {
    if (!openThreadRequest || !effectiveChatId) return;
    if (openThreadRequest.chatId !== effectiveChatId) return;
    updatePanel((state) =>
      openBotPanelThread(state, openThreadRequest.threadRootId, openThreadRequest.label)
    );
    revealOverlay();
    setOpenThreadRequest(null);
  }, [effectiveChatId, openThreadRequest, revealOverlay, setOpenThreadRequest, updatePanel]);

  useEffect(() => {
    if (!effectiveChatId) return;
    botChatsState.markChatRead(effectiveChatId, activeGroupChat?.updatedAt);
  }, [activeGroupChat?.updatedAt, botChatsState.markChatRead, effectiveChatId]);

  const getChildChatRef = useCallback(
    (childSessionId: string) => childChatRefsMap.current.get(childSessionId) ?? null,
    []
  );

  const setChildChatRef = useCallback(
    (childSessionId: string, handle: SessionChatInterfaceHandle | null) => {
      if (handle) {
        childChatRefsMap.current.set(childSessionId, handle);
        const pending = pendingChildPrefillRef.current.get(childSessionId);
        if (pending !== undefined) {
          pendingChildPrefillRef.current.delete(childSessionId);
          requestAnimationFrame(() => {
            handle.setInputText(pending);
          });
        }
      } else {
        childChatRefsMap.current.delete(childSessionId);
      }
    },
    []
  );

  const handleOpenPanelSession = useCallback(
    (targetSessionId: string) => {
      const id = targetSessionId as SessionId;
      if (!id || !workspaceSlug) return;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: id },
        search: { full: true },
      });
    },
    [router, workspaceSlug]
  );

  const handleNavigateFullSession = useCallback(
    (target: SessionNavigationTarget) => {
      const targetId = (target.tabSessionId ?? target.sessionId) as SessionId;
      if (!targetId || !workspaceSlug) return;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: targetId },
        search: { full: true },
      });
    },
    [router, workspaceSlug]
  );

  // Links between conversations stay beside the Bot; only "Open as a full conversation" leaves it.
  const handleNavigatePanelSession = useCallback(
    (target: SessionNavigationTarget) => {
      const targetId = (target.tabSessionId ?? target.sessionId) as SessionId;
      if (!targetId || targetId === botSessionId) return;
      handleOpenPanelSession(targetId);
    },
    [botSessionId, handleOpenPanelSession]
  );

  const handleReplyToBubble = useCallback(
    (reply: BotReplyRef) => {
      writeBotReplyDraft(currentWorkspaceId, botSessionId, reply);
      setReplyDraft(reply);
      requestAnimationFrame(() => {
        botChatRef.current?.focusInput();
      });
    },
    [botSessionId, currentWorkspaceId]
  );

  const handleClearReplyDraft = useCallback(() => {
    writeBotReplyDraft(currentWorkspaceId, botSessionId, null);
    setReplyDraft(null);
  }, [botSessionId, currentWorkspaceId]);

  const handleOpenThread = useCallback(
    (threadRootId: string, previewHint?: string) => {
      updatePanel((state) => openBotPanelThread(state, threadRootId, previewHint));
      revealOverlay();
    },
    [revealOverlay, updatePanel]
  );

  const handleSendThreadReply = useCallback(
    async (prompt: string, replyTo: BotReplyRef): Promise<boolean> => {
      return (await botChatRef.current?.sendCoordinatorThreadReply(prompt, replyTo)) ?? false;
    },
    []
  );

  const handlePrefillPrompt = useCallback(
    (prompt: string, replyTo: BotReplyRef) => {
      writeBotReplyDraft(currentWorkspaceId, botSessionId, replyTo);
      setReplyDraft(replyTo);
      requestAnimationFrame(() => {
        botChatRef.current?.setInputText(prompt);
      });
    },
    [botSessionId, currentWorkspaceId]
  );

  const handleSendTaskCardPrompt = useCallback((prompt: string) => {
    void botChatRef.current?.sendCoordinatorThreadReply(prompt);
  }, []);

  const handlePrefillTaskCardPrompt = useCallback((prompt: string) => {
    botChatRef.current?.setInputText(prompt);
  }, []);

  const handlePrefillChildSession = useCallback(
    (targetSessionId: SessionId, prompt: string) => {
      handleOpenPanelSession(targetSessionId);
      const handle = childChatRefsMap.current.get(targetSessionId);
      if (handle) {
        requestAnimationFrame(() => {
          handle.setInputText(prompt);
        });
      } else {
        pendingChildPrefillRef.current.set(targetSessionId, prompt);
      }
    },
    [handleOpenPanelSession]
  );

  const upsertViewerTab = useCallback(
    (tab: BotViewerTab) => {
      updatePanel((state) => openBotPanelViewer(state, tab));
      revealOverlay();
    },
    [revealOverlay, updatePanel]
  );

  const handleOpenFilePath = useCallback(
    (rawTarget: string) => {
      if (isMobile || !activeSession) return;
      const trimmed = rawTarget.trim();
      if (!trimmed) return;
      const lineMatch = trimmed.match(/^(.*?):(\d+)(?:-(\d+))?$/);
      const filePath = (lineMatch ? lineMatch[1] : trimmed).trim();
      if (!filePath) return;
      const startLine = lineMatch ? Number(lineMatch[2]) : undefined;
      const endLine = lineMatch?.[3] ? Number(lineMatch[3]) : startLine;
      const baseName = filePath.split(/[\\/]/).pop() || filePath;
      const label =
        startLine !== undefined
          ? endLine && endLine !== startLine
            ? `${baseName}:${startLine}-${endLine}`
            : `${baseName}:${startLine}`
          : baseName;
      upsertViewerTab({
        id: `file:${activeSession.id}:${filePath}:${startLine ?? ''}:${endLine ?? ''}`,
        type: 'file',
        filePath,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        sessionId: activeSession.id,
        label,
      });
    },
    [activeSession, isMobile, upsertViewerTab]
  );

  const handleOpenOwnedPrTab = useCallback(
    (
      ownerSessionId: SessionId | null,
      pr: Pick<SessionPullRequestView, 'repoFullName' | 'number' | 'url'>
    ): boolean => {
      if (isMobile) return false;
      const parsed = parseGitHubReferenceUrl(pr.url);
      const repoFullName =
        pr.repoFullName?.trim() || (parsed ? `${parsed.owner}/${parsed.repo}` : '');
      const prNumber = pr.number ?? (parsed?.kind === 'pull' ? parsed.number : null);
      if (!repoFullName || prNumber === null) return false;
      const repoName = repoFullName.split('/')[1] ?? repoFullName;
      upsertViewerTab({
        id: `pr:${repoFullName.toLowerCase()}#${prNumber}`,
        type: 'pr',
        repoFullName,
        prNumber,
        ownerSessionId,
        label: `${repoName} #${prNumber}`,
      });
      return true;
    },
    [isMobile, upsertViewerTab]
  );

  const handleOpenPreviewTab = useCallback(
    (target: BotDeckPreviewTarget): boolean => {
      if (isMobile) {
        if (!workspaceSlug) return false;
        void router.navigate({
          to: '/$workspaceName/sessions/$sessionId',
          params: { workspaceName: workspaceSlug, sessionId: target.sessionId },
          ...(target.previewKind === 'ios_simulator' ? { search: { simulator: true } } : {}),
        });
        return true;
      }
      const label =
        target.label?.trim() ||
        (target.previewKind === 'ios_simulator'
          ? t('inbox.bot.iosSimulator', 'iOS Simulator')
          : t('inbox.bot.webPreview', 'Web Preview'));
      upsertViewerTab({
        id: `preview:${target.previewKind}:${target.sessionId}`,
        type: 'preview',
        previewKind: target.previewKind,
        sessionId: target.sessionId,
        ...(target.url ? { url: target.url } : {}),
        label,
      });
      return true;
    },
    [isMobile, router, t, upsertViewerTab, workspaceSlug]
  );

  const handleOpenExternalLink = useCallback(
    (rawHref: string, linkLabel?: string): boolean => {
      const trimmed = rawHref.trim();
      if (!trimmed) return false;

      const directInboxId = trimmed.startsWith('inbox:')
        ? trimmed.slice('inbox:'.length).trim()
        : (() => {
            try {
              const parsed = new URL(trimmed);
              return parsed.searchParams.get('inbox')?.trim() ?? '';
            } catch {
              return '';
            }
          })();
      if (directInboxId) {
        const targetCard = inboxCards[directInboxId];
        if (targetCard) {
          setDeckSelection({
            botId: targetCard.botId as BotId,
            bucket: resolveBotInboxCardBucket(targetCard),
            cardId: targetCard.id,
          });
          return true;
        }
      }

      if (isMobile) return false;

      if (workspaceSlug) {
        const appSessionMatch =
          /^https?:\/\/[^/]+\/([^/]+)\/sessions\/([A-Za-z0-9_-]+)(?:[/?#].*)?$/i.exec(trimmed);
        if (appSessionMatch) {
          const [, linkWorkspaceSlug, linkedSessionId] = appSessionMatch;
          if (
            decodeURIComponent(linkWorkspaceSlug ?? '') === workspaceSlug &&
            linkedSessionId &&
            linkedSessionId !== botSessionId
          ) {
            handleOpenPanelSession(linkedSessionId);
            return true;
          }
        }
      }

      const githubRef = parseGitHubReferenceUrl(trimmed);
      if (githubRef?.kind === 'pull') {
        return handleOpenOwnedPrTab(null, {
          repoFullName: `${githubRef.owner}/${githubRef.repo}`,
          number: githubRef.number,
          url: trimmed,
        });
      }

      try {
        const parsed = parseBrowserAddress(trimmed);
        if (parsed.engine !== 'public-web') return false;
        if (getPublicBrowserBridge()?.capability !== 'web-contents-view-v1') return false;
        upsertViewerTab({
          id: `url:${parsed.logicalUrl}`,
          type: 'url',
          url: parsed.logicalUrl,
          label: formatExternalUrlTabLabel(parsed.logicalUrl, linkLabel),
        });
        return true;
      } catch {
        return false;
      }
    },
    [
      botSessionId,
      handleOpenOwnedPrTab,
      handleOpenPanelSession,
      inboxCards,
      isMobile,
      setDeckSelection,
      upsertViewerTab,
      workspaceSlug,
    ]
  );

  const handleViewerUrlTabTitleChange = useCallback(
    (tabId: string, title: string) =>
      updatePanel((state) => renameBotPanelViewer(state, tabId, title)),
    [updatePanel]
  );

  const handleCreateBotMemory = useCallback(async () => {
    if (!bot || !isOwner || creatingBotMemory) return;
    if (!runtime || !currentWorkspaceId || runtime.workspaceId !== currentWorkspaceId) {
      toast.error(t('bot.memory.runtimeUnavailable', 'Workspace runtime is unavailable.'));
      return;
    }
    setCreatingBotMemory(true);
    try {
      const { binding } = await createBotMemoryRepo({
        runtime,
        workspaceId: currentWorkspaceId,
        machineId: bot.machineId,
        name: bot.name,
        description: bot.description,
        visibility: bot.kind === 'specialist' ? bot.visibility : 'private',
      });
      await upsertBot({
        ...bot,
        memory: binding,
        updatedAt: Date.now(),
        revision: bot.revision + 1,
      });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t('bot.memory.createFailed', 'Could not create memory repository.')
      );
    } finally {
      setCreatingBotMemory(false);
    }
  }, [bot, creatingBotMemory, currentWorkspaceId, isOwner, runtime, t, upsertBot]);

  const sidePanelTabs = useMemo<SessionSidePanelTabItem[]>(() => {
    const prefix = t('bot.thread.tabPrefix', 'Thread');
    return [
      {
        id: BOT_TASK_BOARD_PANEL_TAB_ID,
        label: t('bot.board.title', 'Tasks'),
        kind: 'board',
        closeable: false,
        pinned: true,
      },
      ...(isOwner
        ? [
            {
              id: BOT_CONNECTORS_PANEL_TAB_ID,
              label: t('bot.triggers.headerLabel', 'Connectors'),
              kind: 'connectors' as const,
              closeable: false,
              pinned: true,
            },
          ]
        : []),
      ...(showMemoryTab
        ? [
            {
              id: BOT_MEMORY_PANEL_TAB_ID,
              label: t('bot.memory.tabLabel', 'Memory'),
              kind: 'memory' as const,
              closeable: false,
              pinned: true,
            },
          ]
        : []),
      ...openedThreadTabs.map((threadTab): SessionSidePanelTabItem => {
        const shortHint = threadTab.previewHint?.trim()
          ? threadTab.previewHint.trim().slice(0, 28)
          : '';
        return {
          id: getBotThreadPanelTabId(threadTab.threadRootId),
          label: shortHint ? `${prefix}: ${shortHint}` : prefix,
          kind: 'session',
          closeable: true,
        };
      }),
      ...panelSessions.map((panelSession): SessionSidePanelTabItem => ({
        id: getPanelSessionTabId(panelSession.id),
        label: panelSession.title?.trim() || t('sessions.untitled', 'Untitled session'),
        kind: 'session',
        closeable: true,
        mentionSessionId: panelSession.id,
      })),
      ...viewerTabs.map((tab): SessionSidePanelTabItem => ({
        id: tab.id,
        label: tab.label,
        kind:
          tab.type === 'preview'
            ? tab.previewKind === 'ios_simulator'
              ? 'ios-simulator'
              : 'browser'
            : tab.type === 'url'
              ? 'browser'
              : tab.type === 'file'
                ? 'file'
                : 'pr',
        ...(tab.type === 'file' ? { filePath: tab.filePath } : {}),
        closeable: true,
      })),
    ];
  }, [isOwner, openedThreadTabs, panelSessions, showMemoryTab, t, viewerTabs]);

  const handleCloseSidePanelTab = useCallback(
    (tabId: string) => updatePanel((state) => closeBotPanelTab(state, tabId)),
    [updatePanel]
  );

  const handleClosePanelSessionTab = useCallback(
    (targetSessionId: SessionId) => handleCloseSidePanelTab(getPanelSessionTabId(targetSessionId)),
    [handleCloseSidePanelTab]
  );

  const panelSessionActions = useBotPanelSessionActions({
    activePanelSession: isMobile ? null : activePanelSession,
    realPanelSessionIds,
    getChatRef: getChildChatRef,
    onOpenPanelSession: handleOpenPanelSession,
    onClosePanelSessionTab: handleClosePanelSessionTab,
  });

  const handleTogglePanel = useCallback(() => {
    if (overlayPanel) setOverlayOpen((open) => !open);
    else updatePanel((state) => ({ ...state, open: !state.open }));
  }, [overlayPanel, updatePanel]);

  const handleRestoreBotSession = useCallback(async () => {
    if (!activeSession) return;
    await restoreSession(activeSession.id);
  }, [activeSession, restoreSession]);

  // Keep panel tabs clean if the underlying session disappears or Connectors is hidden
  useEffect(() => {
    if (
      botsCatalogLoaded &&
      metaCacheReady &&
      activePanelTabId !== BOT_TASK_BOARD_PANEL_TAB_ID &&
      !sidePanelTabs.some((tab) => tab.id === activePanelTabId)
    ) {
      updatePanel((state) => ({ ...state, activeTabId: BOT_TASK_BOARD_PANEL_TAB_ID }));
    }
  }, [activePanelTabId, botsCatalogLoaded, metaCacheReady, sidePanelTabs, updatePanel]);

  const sharedOwnerLabel =
    !isOwner && ownerDisplayName
      ? t('bot.shared.byOwner', 'by {{name}}', { name: ownerDisplayName })
      : null;

  const leftSlot = isMobile ? (
    <Button
      icon
      size="small"
      variant="ghost"
      aria-label={t('commands.sidebar.toggle', 'Toggle Sidebar')}
      onClick={toggleMobileSidebar}
    >
      <Menu size={16} aria-hidden="true" />
    </Button>
  ) : isLeftSidebarHidden ? (
    <SidebarHistoryControls onToggleSidebar={() => showNavigationSidebar()} />
  ) : null;

  if (!botsCatalogLoaded || !metaCacheReady) {
    return (
      <div {...stylex.props(styles.centerState)}>
        <Spinner />
      </div>
    );
  }

  const isSessionAccessDenied = Boolean(
    bot &&
    !canAccessActiveGroupChat &&
    canDirectChatBot &&
    activeSession &&
    !canAccessBotSessionForUser(bot, activeSession, currentUserId).allowed
  );

  // Immediate UI revocation gate when the Bot owner switches a shared Bot back to private or archives it.
  if (bot && ((!canDiscoverBot && !canAccessActiveGroupChat) || isSessionAccessDenied)) {
    return (
      <BotAccessGate
        testId="bot-access-revoked"
        icon={<Lock size={20} aria-hidden="true" />}
        title={t('bot.shared.revokedTitle', 'This Bot is no longer available')}
        description={t(
          'bot.shared.revokedDescription',
          'The owner changed this Bot back to private or archived it.'
        )}
        actionLabel={
          workspaceSlug ? t('bot.shared.backToWorkspace', 'Back to workspace') : undefined
        }
        onAction={
          workspaceSlug
            ? () => {
                void router.navigate({
                  to: '/$workspaceName/chat',
                  params: { workspaceName: workspaceSlug },
                });
              }
            : undefined
        }
      />
    );
  }

  // A colleague's Primary Bot opens the request conversation, never its private Session.
  if (bot && canDiscoverBot && !canDirectChatBot && !canAccessActiveGroupChat) {
    const colleagueName = ownerDisplayName ?? bot.name;
    if (ownPrimaryBot) {
      return (
        <ColleagueBotChat
          // The composer's text and files belong to this account only.
          key={`${ownPrimaryBot.id}:${bot.id}`}
          bot={bot}
          ownBot={ownPrimaryBot}
          colleagueName={colleagueName}
          header={
            <BotSessionTopBar
              botName={t('bot.collab.primaryGuardTitle', "{{name}}'s personal assistant", {
                name: colleagueName,
              })}
              avatarUrl={botAvatarUrl}
              leftSlot={leftSlot}
            />
          }
        />
      );
    }
    return (
      <BotAccessGate
        testId="colleague-bot-needs-own-assistant"
        icon={<ShieldCheck size={20} aria-hidden="true" />}
        title={t('bot.collab.primaryGuardTitle', "{{name}}'s personal assistant", {
          name: colleagueName,
        })}
        description={t(
          'bot.collab.needOwnAssistant',
          'Set up your own assistant to exchange messages with {{name}}.',
          { name: colleagueName }
        )}
        actionLabel={workspaceSlug ? t('settings.bot.startSetup', 'Set up assistant') : undefined}
        onAction={
          workspaceSlug
            ? () => {
                void router.navigate({
                  to: '/$workspaceName/bots/new',
                  params: { workspaceName: workspaceSlug },
                });
              }
            : undefined
        }
      />
    );
  }

  if (!bot || !activeSession || bot.isArchived) {
    return (
      <BotAccessGate
        title={t('sessions.notFound.title', "This session isn't here")}
        description={t(
          'sessions.notFound.description',
          'It may have been deleted, or the link that opened it is out of date.'
        )}
        actionLabel={workspaceSlug ? t('settings.bot.startSetup', 'Set up assistant') : undefined}
        onAction={
          workspaceSlug
            ? () => {
                void router.navigate({
                  to: '/$workspaceName/bots/new',
                  params: { workspaceName: workspaceSlug },
                });
              }
            : undefined
        }
      />
    );
  }

  const botName = bot.name ?? activeSession.title?.trim() ?? DEFAULT_BOT_NAME;
  const openBotSettings = isOwner
    ? () => {
        if (bot.kind === 'specialist') {
          setSpecialistSettingsOpen(true);
          return;
        }
        openSettings('bot');
      }
    : undefined;

  const activeBotInboxCards = Object.values(inboxCards).filter(
    (c) => c.botId === bot.id && c.status === 'active'
  );

  const channelDisplayName = activeGroupChat
    ? formatBotChatDisplayTitle({
        chat: activeGroupChat,
        botName,
        currentUserId: currentUserId ?? '',
        resolveMemberName: (id) => resolveWorkspaceMemberDisplayName(members, id) || id,
        mode: 'rows',
        labels: {
          mainChat: t('chats.mainChat', 'Main chat'),
          untitled: t('chats.untitled', 'Untitled channel'),
        },
      })
    : t('chats.mainChat', 'Main chat');

  const channelOtherMembers: BotChatMemberInfo[] = activeGroupChat
    ? activeGroupChat.memberUserIds
        .filter((id) => id !== currentUserId)
        .map((id) => {
          const m = members.find((candidate) => candidate.userId === id);
          return {
            userId: id,
            name: resolveWorkspaceMemberDisplayName(members, id) || id,
            avatarUrl: m?.image ?? null,
          };
        })
    : [];

  const activeThreadTab = activeThreadRootId
    ? (openedThreadTabs.find((tab) => tab.threadRootId === activeThreadRootId) ?? null)
    : null;

  const panelToggleLabel = isPanelOpen
    ? t('sessions.sidebar.hide', 'Hide sidebar')
    : t('sessions.sidebar.show', 'Show sidebar');
  const panelToggleButton = (
    <Button
      icon
      size="small"
      variant="ghost"
      aria-label={panelToggleLabel}
      title={panelToggleLabel}
      onClick={handleTogglePanel}
    >
      <PanelRight size={15} aria-hidden="true" />
    </Button>
  );

  const mobileTopBar = isMobile ? (
    <BotSessionTopBar
      botName={isChannelView ? `# ${channelDisplayName}` : botName}
      avatarUrl={botAvatarUrl}
      ownerLabel={sharedOwnerLabel}
      machineName={sessionMachine?.name ?? null}
      onIdentityClick={openBotSettings}
      identityTitle={
        isOwner
          ? bot.kind === 'specialist'
            ? t('bot.specialist.editTitle', 'Specialist Bot Settings')
            : t('settings.tabs.bot', 'Assistant')
          : undefined
      }
      leftSlot={leftSlot}
      rightSlot={
        !isPanelOpen || overlayPanel ? (
          <div ref={setToolbarContainer} {...stylex.props(styles.panelToolbarHost)} />
        ) : undefined
      }
      xstyle={[
        isMobile ? styles.mobileHeader : headerStyle,
        !isMobile && isLeftSidebarHidden && hasMacOSTitlebarInset && styles.topBarMacInset,
        !isMobile && (!isPanelOpen || narrowCard) && windowsCaptionPadStyle,
      ]}
    />
  ) : null;

  const channelEmptyState =
    isChannelView && activeGroupChat && !activeGroupChat.mainChatOf ? (
      <BotChatEmptyChannelView
        botName={botName}
        botAvatarUrl={botAvatarUrl}
        otherMembers={channelOtherMembers}
        channelName={channelDisplayName}
        canRename={canRenameBotChat(activeGroupChat, bot, currentUserId)}
        onRename={() =>
          setChatSettingsRequest({
            chatId: activeGroupChat.chatId,
            rename: true,
            nonce: Date.now(),
          })
        }
        onOpenSettings={() =>
          setChatSettingsRequest({
            chatId: activeGroupChat.chatId,
            rename: false,
            nonce: Date.now(),
          })
        }
      />
    ) : undefined;

  const rawChatSurface = (
    <BotChatSurface
      ref={botChatRef}
      session={activeSession}
      bot={bot}
      botAvatarUrl={botAvatarUrl}
      onOpenBotSettings={openBotSettings}
      isVisible={true}
      syncEnabled={true}
      replyDraft={replyDraft}
      onClearReplyDraft={handleClearReplyDraft}
      onOpenThread={handleOpenThread}
      onOpenPr={isMobile ? undefined : handleOpenOwnedPrTab}
      onOpenPreview={handleOpenPreviewTab}
      onOpenSession={isMobile ? undefined : handleOpenPanelSession}
      onNavigateSession={handleNavigatePanelSession}
      onFilePathClick={isMobile ? undefined : handleOpenFilePath}
      onRestoreSession={handleRestoreBotSession}
      onThreadHostStateChange={setThreadHostState}
      toolbarContainer={isMobile ? toolbarContainer : null}
      toolbarEndSlot={isMobile ? panelToggleButton : null}
      channelView={isChannelView}
      hideIdentityHeader={isMobile || isChannelView}
      customEmptyState={channelEmptyState}
      headerLeftSlot={!isMobile && !isChannelView ? leftSlot : null}
      headerLeftXstyle={
        !isMobile && !isChannelView
          ? [
              isLeftSidebarHidden && hasMacOSTitlebarInset && styles.topBarMacInset,
              macTrafficLightRowPadStyle,
              windowsCaptionRowPadStyle,
            ]
          : undefined
      }
      headerRightSlot={!isMobile && !isChannelView && !isPanelOpen ? panelToggleButton : null}
      headerRightXstyle={
        !isMobile && !isChannelView
          ? [
              macTrafficLightRowPadStyle,
              windowsCaptionRowPadStyle,
              !isPanelOpen && windowsCaptionPadStyle,
            ]
          : undefined
      }
      showWindowDragStrip={!isMobile && !isChannelView}
    />
  );

  const chatSurface =
    isChannelView && !isMobile ? (
      <div {...stylex.props(styles.channelShell)} data-bot-channel-view="">
        <header
          data-bot-channel-header=""
          {...stylex.props(
            styles.channelHeader,
            headerStyle,
            isLeftSidebarHidden && hasMacOSTitlebarInset && styles.topBarMacInset,
            !isPanelOpen && windowsCaptionPadStyle
          )}
        >
          <div {...stylex.props(styles.channelBreadcrumb)}>
            {leftSlot}
            <button
              type="button"
              onClick={openBotSettings}
              disabled={!openBotSettings}
              {...stylex.props(styles.channelCrumbBtn)}
            >
              <BotSidebarAvatar avatarUrl={botAvatarUrl} active size={16} />
              <span {...stylex.props(styles.channelCrumbText)}>{botName}</span>
            </button>
            <ChevronRight size={13} aria-hidden="true" {...stylex.props(styles.channelCrumbSep)} />
            <button
              type="button"
              onClick={() => {
                if (activeThreadRootId && isPanelOpen) {
                  updatePanel((state) => ({ ...state, open: false }));
                  return;
                }
                if (activeGroupChat) {
                  setChatSettingsRequest({
                    chatId: activeGroupChat.chatId,
                    rename: false,
                    nonce: Date.now(),
                  });
                } else {
                  openBotSettings?.();
                }
              }}
              {...stylex.props(styles.channelCrumbBtn, styles.channelCrumbStrong)}
            >
              <Hash size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span {...stylex.props(styles.channelCrumbText)}>{channelDisplayName}</span>
            </button>
            {activeThreadRootId && isPanelOpen ? (
              <>
                <ChevronRight
                  size={13}
                  aria-hidden="true"
                  {...stylex.props(styles.channelCrumbSep)}
                />
                <span {...stylex.props(styles.channelCrumbBtn)}>
                  <span {...stylex.props(styles.channelCrumbText)}>
                    {activeThreadTab?.previewHint?.trim() || t('chats.thread', 'Thread')}
                  </span>
                </span>
              </>
            ) : null}
          </div>

          <div {...stylex.props(styles.channelHeaderRight)}>
            {activeBotInboxCards.length > 0 ? (
              <button
                type="button"
                data-bot-channel-needs-you=""
                onClick={() =>
                  setDeckSelection({
                    botId: bot.id,
                    bucket: 'active',
                    cardId: activeBotInboxCards[0]!.id,
                  })
                }
                {...stylex.props(styles.channelNeedsYouPill)}
              >
                <span aria-hidden="true" {...stylex.props(styles.channelNeedsYouDot)} />
                <Inbox size={12} aria-hidden="true" />
                <span>
                  {activeBotInboxCards.length === 1
                    ? t('inbox.bot.needYouOne', '1 needs you')
                    : t('inbox.bot.needYouMany', '{{count}} need you', {
                        count: activeBotInboxCards.length,
                      })}
                </span>
              </button>
            ) : null}

            {activeGroupChat && channelOtherMembers.length > 0 ? (
              <button
                type="button"
                aria-label={t('chats.settings_channels', 'Channel settings')}
                onClick={() =>
                  setChatSettingsRequest({
                    chatId: activeGroupChat.chatId,
                    rename: false,
                    nonce: Date.now(),
                  })
                }
                {...stylex.props(styles.channelBotSettingsBtn)}
              >
                <BotChatAvatarStack
                  botAvatarUrl={botAvatarUrl}
                  otherMembers={channelOtherMembers}
                  size={22}
                />
              </button>
            ) : null}

            {openBotSettings ? (
              <button
                type="button"
                aria-label={t('chats.botSettings', '{{botName}} settings', { botName })}
                title={t('chats.botSettings', '{{botName}} settings', { botName })}
                onClick={openBotSettings}
                {...stylex.props(styles.channelBotSettingsBtn)}
              >
                <BotSidebarAvatar avatarUrl={botAvatarUrl} active size={16} />
                <span aria-hidden="true" {...stylex.props(styles.channelBotGearBadge)}>
                  <Settings size={9} aria-hidden="true" />
                </span>
              </button>
            ) : null}

            {!isPanelOpen ? panelToggleButton : null}
          </div>
        </header>

        <nav
          aria-label={t('chats.channelTabs', 'Channel views')}
          data-bot-channel-tabs=""
          {...stylex.props(styles.channelTabsBar)}
        >
          <button
            type="button"
            role="tab"
            aria-selected={channelActiveTab === 'chat'}
            data-bot-channel-tab="chat"
            onClick={() => setChannelActiveTab('chat')}
            {...stylex.props(
              styles.channelTabBtn,
              channelActiveTab === 'chat' && styles.channelTabBtnActive
            )}
          >
            <MessageSquare size={14} aria-hidden="true" />
            <span>{t('chats.chatTab', 'Chat')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={channelActiveTab === 'tasks'}
            data-bot-channel-tab="tasks"
            onClick={() => setChannelActiveTab('tasks')}
            {...stylex.props(
              styles.channelTabBtn,
              channelActiveTab === 'tasks' && styles.channelTabBtnActive
            )}
          >
            <Kanban size={14} aria-hidden="true" />
            <span>{t('chats.tasksTab', 'Tasks')}</span>
          </button>
        </nav>

        <div {...stylex.props(styles.channelBody)}>
          <div
            {...stylex.props(styles.absoluteFill, channelActiveTab !== 'chat' && styles.hidden)}
            aria-hidden={channelActiveTab !== 'chat'}
          >
            {rawChatSurface}
          </div>
          {channelActiveTab === 'tasks' ? (
            <div {...stylex.props(styles.absoluteFill)}>
              <BotTaskBoard
                coordinatorSessionId={activeSession.id}
                conversationView={threadHostState?.conversationView ?? null}
                onOpenSession={handleOpenPanelSession}
                onOpenPr={(ownerId, pr) => {
                  handleOpenOwnedPrTab(ownerId as SessionId, pr);
                }}
                onJumpToMessage={(turnId) => {
                  setChannelActiveTab('chat');
                  requestAnimationFrame(() => botChatRef.current?.scrollToMessage(turnId));
                }}
                onSendCoordinatorPrompt={handleSendTaskCardPrompt}
                onPrefillCoordinatorPrompt={(prompt) => {
                  setChannelActiveTab('chat');
                  handlePrefillTaskCardPrompt(prompt);
                }}
                hideTitle
              />
            </div>
          ) : null}
        </div>
      </div>
    ) : (
      rawChatSurface
    );

  const renderPanelContent = (visible: boolean) => (
    <>
      <div
        {...stylex.props(
          styles.absoluteFill,
          activePanelTabId !== BOT_TASK_BOARD_PANEL_TAB_ID && styles.hidden
        )}
        aria-hidden={activePanelTabId !== BOT_TASK_BOARD_PANEL_TAB_ID}
      >
        <BotTaskBoard
          coordinatorSessionId={activeSession.id}
          conversationView={threadHostState?.conversationView ?? null}
          onOpenSession={handleOpenPanelSession}
          onOpenPr={(ownerId, pr) => {
            handleOpenOwnedPrTab(ownerId as SessionId, pr);
          }}
          onJumpToMessage={(turnId) => botChatRef.current?.scrollToMessage(turnId)}
          onSendCoordinatorPrompt={handleSendTaskCardPrompt}
          onPrefillCoordinatorPrompt={handlePrefillTaskCardPrompt}
          hideTitle
        />
      </div>

      {isOwner ? (
        <div
          {...stylex.props(
            styles.absoluteFill,
            activePanelTabId !== BOT_CONNECTORS_PANEL_TAB_ID && styles.hidden
          )}
          aria-hidden={activePanelTabId !== BOT_CONNECTORS_PANEL_TAB_ID}
        >
          <BotConnectorsPanel
            coordinatorSessionId={activeSession.id}
            botId={bot.id}
            machineId={activeSession.machineId}
            active={visible && activePanelTabId === BOT_CONNECTORS_PANEL_TAB_ID}
            onOpenSession={handleOpenPanelSession}
          />
        </div>
      ) : null}

      {showMemoryTab ? (
        <div
          data-testid="bot-memory-panel"
          {...stylex.props(
            styles.absoluteFill,
            activePanelTabId !== BOT_MEMORY_PANEL_TAB_ID && styles.hidden
          )}
          aria-hidden={activePanelTabId !== BOT_MEMORY_PANEL_TAB_ID}
        >
          {botMemoryRepo ? (
            <MemoryRepoBrowser
              repo={botMemoryRepo}
              machineId={memoryTargetMachineId}
              machineOnline={memoryTargetMachineOnline}
              machineLabel={memoryTargetMachineLabel}
              compact
              active={visible && activePanelTabId === BOT_MEMORY_PANEL_TAB_ID}
            />
          ) : (
            <div {...stylex.props(styles.centerState)}>
              <span {...stylex.props(styles.revokedIconTile)}>
                <Brain size={20} aria-hidden="true" />
              </span>
              <div {...stylex.props(styles.centerTitle)}>
                {t('bot.memory.emptyTitle', 'No memory linked yet')}
              </div>
              <div>
                {t(
                  'bot.memory.emptyBody',
                  'Create a Lody Memory repository to store this Bot’s SOUL.md and persistent notes.'
                )}
              </div>
              <Button
                variant="primary"
                size="small"
                disabled={creatingBotMemory}
                data-bot-memory-create=""
                onClick={() => void handleCreateBotMemory()}
              >
                {creatingBotMemory ? <Spinner size="small" /> : null}
                {t('bot.memory.createButton', 'Create memory')}
              </Button>
            </div>
          )}
        </div>
      ) : null}

      {openedThreadTabs.map((threadTab) => {
        const isThreadActive = activeThreadRootId === threadTab.threadRootId;
        return (
          <div
            key={threadTab.threadRootId}
            {...stylex.props(
              styles.absoluteFill,
              styles.conversationContainment,
              !isThreadActive && styles.hidden
            )}
            aria-hidden={!isThreadActive || !visible}
          >
            <ConnectedBotThreadPanel
              coordinatorSessionId={activeSession.id}
              threadRootId={threadTab.threadRootId}
              previewHint={threadTab.previewHint}
              conversationView={threadHostState?.conversationView ?? null}
              threadIndex={threadHostState?.threadIndex}
              onOpenTask={handleOpenPanelSession}
              onOpenPr={(ownerId, pr) => {
                handleOpenOwnedPrTab(ownerId as SessionId, pr);
              }}
              onOpenExternalLink={handleOpenExternalLink}
              onNavigateSession={handleNavigatePanelSession}
              onSendReply={handleSendThreadReply}
              onPrefillChildSession={handlePrefillChildSession}
              agentActivityLabel={threadHostState?.agentActivityLabel ?? null}
              agentActivityTone={threadHostState?.agentActivityTone ?? 'primary'}
              isVisible={isThreadActive && visible}
            />
          </div>
        );
      })}

      {!isMobile &&
        panelSessions.map((panelSession) => {
          if (!shownPanel.tabIds.has(getPanelSessionTabId(panelSession.id))) return null;
          const isChildActive = activePanelSessionId === panelSession.id;
          const panelActionProps = panelSessionActions.getSessionProps(panelSession, {
            isActive: isChildActive,
            menuContainer: panelSessionMenuContainer,
          });
          return (
            <div
              key={panelSession.id}
              {...stylex.props(
                styles.absoluteFill,
                styles.conversationContainment,
                !isChildActive && styles.hidden
              )}
              aria-hidden={!isChildActive || !visible}
            >
              <SessionChatInterface
                ref={(handle) => setChildChatRef(panelSession.id, handle)}
                session={panelSession}
                workspaceSession={panelSession}
                hideHeader
                syncEnabled={
                  (isChildActive && visible) ||
                  panelSessionActions.isOptimisticFork(panelSession.id)
                }
                isVisible={isChildActive && visible}
                isChildTab
                onOpenPrTab={(target) => {
                  if (target.provider === 'github') {
                    handleOpenOwnedPrTab(panelSession.id, {
                      repoFullName: target.repoFullName,
                      number: target.prNumber,
                      url: `https://github.com/${target.repoFullName}/pull/${target.prNumber}`,
                    });
                  }
                }}
                onNavigateSession={handleNavigatePanelSession}
                className={stylex.props(styles.rootFill).className}
                {...panelActionProps}
              />
            </div>
          );
        })}

      {!isMobile &&
        viewerTabs.map((tab) => {
          if (!shownPanel.tabIds.has(tab.id)) return null;
          const isViewerActive = activeViewerTab?.id === tab.id;
          return (
            <div
              key={tab.id}
              {...stylex.props(styles.absoluteFill, !isViewerActive && styles.hidden)}
              aria-hidden={!isViewerActive || !visible}
            >
              {tab.type === 'pr' ? (
                <PrTabContainer
                  repoFullName={tab.repoFullName}
                  prNumber={tab.prNumber}
                  sessionId={tab.ownerSessionId}
                  actionSessionId={tab.ownerSessionId}
                  visible={isViewerActive && visible}
                  className={stylex.props(styles.rootFill).className}
                />
              ) : tab.type === 'preview' ? (
                <BotPreviewViewerTab
                  tab={tab}
                  fallbackSession={activeSession ?? null}
                  active={isViewerActive && visible}
                  className={stylex.props(styles.rootFill).className}
                />
              ) : tab.type === 'file' ? (
                activeSession ? (
                  <SessionFileContentView
                    sessionId={tab.sessionId}
                    session={activeSession}
                    filePath={tab.filePath}
                    startLine={tab.startLine}
                    endLine={tab.endLine}
                  />
                ) : null
              ) : (
                <OwnedUrlViewer
                  tabId={tab.id}
                  initialUrl={tab.url}
                  active={isViewerActive && visible}
                  className={stylex.props(styles.rootFill).className}
                  onTitleChange={(title) => handleViewerUrlTabTitleChange(tab.id, title)}
                />
              )}
            </div>
          );
        })}
    </>
  );

  const isWideSideTab =
    activeThreadRootId !== null || activePanelSessionId !== null || activeViewerTab !== null;
  const defaultSizes = isWideSideTab ? { main: 58, sidebar: 42 } : { main: 66, sidebar: 34 };

  const desktopSecondaryPanel = (
    <div {...stylex.props(styles.sidePanelShell)}>
      <SessionSidePanelTabBar
        scopeKey={botId}
        tabs={sidePanelTabs}
        activeTabId={activePanelTabId}
        onTabSelect={setActivePanelTabId}
        onTabClose={handleCloseSidePanelTab}
        closeTabLabel={(tabLabel) =>
          t('sessions.fileViewer.closeTab', 'Close {{fileName}}', { fileName: tabLabel })
        }
        moreSlot={
          activePanelSession ? (
            <div data-bot-panel-session-actions="" {...stylex.props(styles.panelSessionActions)}>
              <div
                ref={setPanelSessionMenuContainer}
                data-bot-panel-session-menu-host=""
                {...stylex.props(styles.panelToolbarHost)}
              />
              <Button
                icon
                size="small"
                variant="ghost"
                title={t('bot.panelSession.openFull', 'Open as a full conversation')}
                aria-label={t('bot.panelSession.openFull', 'Open as a full conversation')}
                onClick={() => handleNavigateFullSession({ sessionId: activePanelSession.id })}
              >
                <SquareArrowOutUpRight size={14} aria-hidden="true" />
              </Button>
            </div>
          ) : undefined
        }
        endSlot={narrowCard ? null : panelToggleButton}
        xstyle={[
          activePanelTabId === BOT_TASK_BOARD_PANEL_TAB_ID && styles.taskTabBar,
          narrowCard ? RAIL_HEADER_STYLE : headerStyle,
          !narrowCard && windowsCaptionPadStyle,
        ]}
      />
      <div {...stylex.props(styles.sidePanelBody)}>{renderPanelContent(isPanelOpen)}</div>
    </div>
  );

  return (
    <BotConversationLinks conversationId={botSessionId} onOpen={handleOpenPanelSession}>
      <PrLinkProvider
        onOpenPrTab={
          !isMobile
            ? (target) => {
                if (target.provider === 'github') {
                  handleOpenOwnedPrTab(null, {
                    repoFullName: target.repoFullName,
                    number: target.prNumber,
                    url: `https://github.com/${target.repoFullName}/pull/${target.prNumber}`,
                  });
                }
              }
            : undefined
        }
        canOpenPrTab={(target) =>
          !isMobile && target.provider === 'github' && prLinkOpenDestination !== 'browser'
        }
        canForceOpenPrTab={(target) => !isMobile && target.provider === 'github'}
      >
        <BotConversationProvider
          coordinatorSessionId={activeSession.id}
          onOpenTask={handleOpenPanelSession}
          onOpenPr={(ownerId, pr) => {
            if (prLinkOpenDestination === 'browser' && pr.url) {
              handleOpenExternalLink(pr.url);
              return;
            }
            handleOpenOwnedPrTab(ownerId as SessionId, pr);
          }}
          onOpenExternalLink={handleOpenExternalLink}
          replyCountByRootId={threadHostState?.threadIndex.replyCountByRootId}
          activeThreadRootId={isPanelOpen ? activeThreadRootId : null}
          onReplyToBubble={handleReplyToBubble}
          onOpenThread={handleOpenThread}
          onSendCoordinatorPrompt={handleSendThreadReply}
          onPrefillCoordinatorPrompt={handlePrefillPrompt}
          onPrefillChildSession={handlePrefillChildSession}
        >
          {isMobile ? (
            <div {...stylex.props(styles.mobileShell)}>
              {mobileTopBar}
              <div {...stylex.props(styles.mobileBody)}>{chatSurface}</div>
              <Drawer.Root open={isPanelOpen} onOpenChange={setOverlayOpen}>
                <Drawer.Content side="bottom" xstyle={styles.mobileDrawerContent}>
                  <div {...stylex.props(styles.mobileDrawerTabs)}>
                    <Button
                      size="small"
                      variant={
                        activePanelTabId === BOT_TASK_BOARD_PANEL_TAB_ID ? 'primary' : 'ghost'
                      }
                      onClick={() => setActivePanelTabId(BOT_TASK_BOARD_PANEL_TAB_ID)}
                    >
                      {t('bot.board.title', 'Tasks')}
                    </Button>
                    {isOwner ? (
                      <Button
                        size="small"
                        variant={
                          activePanelTabId === BOT_CONNECTORS_PANEL_TAB_ID ? 'primary' : 'ghost'
                        }
                        onClick={() => setActivePanelTabId(BOT_CONNECTORS_PANEL_TAB_ID)}
                      >
                        {t('bot.triggers.headerLabel', 'Connectors')}
                      </Button>
                    ) : null}
                    {showMemoryTab ? (
                      <Button
                        size="small"
                        variant={activePanelTabId === BOT_MEMORY_PANEL_TAB_ID ? 'primary' : 'ghost'}
                        onClick={() => setActivePanelTabId(BOT_MEMORY_PANEL_TAB_ID)}
                      >
                        {t('bot.memory.tabLabel', 'Memory')}
                      </Button>
                    ) : null}
                    {activeThreadRootId ? (
                      <Button size="small" variant="primary" onClick={() => undefined}>
                        {t('bot.thread.tabPrefix', 'Thread')}
                      </Button>
                    ) : null}
                  </div>
                  <div {...stylex.props(styles.mobileDrawerBody)}>
                    {renderPanelContent(isPanelOpen)}
                  </div>
                </Drawer.Content>
              </Drawer.Root>
            </div>
          ) : (
            <div ref={observeCard} {...stylex.props(styles.rootFill)}>
              <DesktopSessionDetailLayout
                overlaySidebar={narrowCard}
                defaultSizes={defaultSizes}
                topBar={null}
                chatSurfaces={chatSurface}
                terminalDock={null}
                secondaryPanel={desktopSecondaryPanel}
                sidebarOpen={isPanelOpen}
                onSidebarCollapse={handleTogglePanel}
                deleteConfirmDialog={null}
                sidebarRestoreSeq={panelRestoreSeq}
              />
            </div>
          )}

          {panelSessionActions.dialogs}
          {isOwner && bot?.kind === 'specialist' ? (
            <SpecialistBotDialog
              open={specialistSettingsOpen}
              onOpenChange={setSpecialistSettingsOpen}
              mode="edit"
              editBot={bot}
              onArchived={() => {
                if (workspaceSlug) {
                  void router.navigate({
                    to: '/$workspaceName/chat',
                    params: { workspaceName: workspaceSlug },
                  });
                }
              }}
            />
          ) : null}
        </BotConversationProvider>
      </PrLinkProvider>
    </BotConversationLinks>
  );
}
