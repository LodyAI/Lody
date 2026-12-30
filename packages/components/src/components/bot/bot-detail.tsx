import * as stylex from '@stylexjs/stylex';
import {
  canAccessBotSessionForUser,
  canDirectChatWorkspaceBot,
  canManageWorkspaceBot,
  canReadWorkspaceBot,
  DEFAULT_BOT_NAME,
  getSessionRoomId,
  isLodyMemoryBinding,
  parseBrowserAddress,
  resolveBotMemberChatSessions,
  type BotId,
  type BotReplyRef,
  type SessionId,
  type SessionMeta,
  type SessionPullRequestView,
} from '@lody/shared';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { Button } from '@lody/ui/button';
import { Drawer } from '@lody/ui/drawer';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  Brain,
  Lock,
  Menu,
  MessageSquarePlus,
  PanelRight,
  ShieldCheck,
  SquareArrowOutUpRight,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  getAllAgentConfigAtom,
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
import { useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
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
import { RAIL_HEADER_STYLE, useWindowsCaptionPadStyle } from '@/ui/window-drag-region';
import { BotConversationLinks } from './bot-conversation-links';
import {
  BotChatSurface,
  type BotChatSurfaceHandle,
  type BotThreadHostState,
} from './bot-chat-surface';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import { resolveBotAgentConfig } from './bot-run-config';
import { createBotSession, useResetBotConversation } from './bot-session-lifecycle';
import { readBotReplyDraft, writeBotReplyDraft } from './bot-composer-draft';
import { BotConversationProvider } from './bot-conversation';
import { formatExternalUrlTabLabel, OwnedUrlViewer, usePanelSessionMetas } from './bot-side-panel';
import {
  BOT_CONNECTORS_PANEL_TAB_ID,
  BOT_MEMORY_PANEL_TAB_ID,
  BOT_TASK_BOARD_PANEL_TAB_ID,
  botSidePanelKey,
  botSidePanelsAtom,
  closeBotPanelTab,
  getPanelSessionTabId,
  openBotPanelSession,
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
import { BotSessionTopBar, LodyBotMascot } from './lody-bot-icon';
import { BotTaskBoard } from './bot-task-board';
import { SpecialistBotDialog } from './specialist-bot-dialog';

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
    borderInlineStartWidth: '0.5px',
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
  sharedIntroShell: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    width: '100%',
    minHeight: 0,
    minWidth: 0,
    backgroundColor: colors.background,
  },
  sharedIntroBody: {
    display: 'flex',
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: space[6],
    overflowY: 'auto',
  },
  sharedIntroCard: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[3],
    width: '100%',
    maxWidth: 440,
    padding: 28,
    borderRadius: 20,
    cornerShape: corner.shape,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    textAlign: 'center',
  },
  sharedIntroAvatarWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 72,
    height: 72,
    borderRadius: radius.full,
    overflow: 'hidden',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.wellBackground,
  },
  sharedIntroAvatarImg: {
    display: 'block',
    width: '100%',
    height: '100%',
    objectFit: 'cover',
  },
  sharedIntroName: {
    margin: 0,
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    fontWeight: 600,
    color: colors.label,
  },
  sharedIntroMetaPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    paddingBlock: 4,
    paddingInline: 10,
    borderRadius: radius.full,
    backgroundColor: colors.wellBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  sharedIntroDesc: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  sharedIntroPrivacyNote: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    paddingBlock: 8,
    paddingInline: 12,
    borderRadius: radius.medium,
    backgroundColor: colors.wellBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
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

interface BotDetailProps {
  /** First-class `BotId` from `/$workspaceName/bots/$botId` (also falls back to `activeSessionId`). */
  botId: BotId | string;
}

export function BotDetail({ botId }: BotDetailProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const isMobile = useIsMobile();
  const toggleMobileSidebar = useSetAtom(toggleMobileDrawerAtom);
  const { openSettings } = useOpenSettings();
  const { createSession, archiveSession, restoreSession } = useSessionActions();
  const { resetBotConversation, creating: creatingFreshBotSession } = useResetBotConversation();
  const { allActiveSessions } = useVisibleSessionMetas();
  const { members } = useWorkspaceMembers();
  const currentUserId = useWorkspaceLocalAccountId();
  const allExecutorConfigs = useAtomValue(getAllAgentConfigAtom);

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
  const { active: sharedMemberSession, stale: staleSharedMemberSessions } = useMemo(
    () =>
      bot && !isOwner
        ? resolveBotMemberChatSessions(allActiveSessions, bot, currentUserId)
        : { active: null, stale: [] },
    [allActiveSessions, bot, currentUserId, isOwner]
  );
  const staleSharedMemberSessionsRef = useRef(staleSharedMemberSessions);
  staleSharedMemberSessionsRef.current = staleSharedMemberSessions;
  const ownerDisplayName = useMemo(
    () =>
      bot && !isOwner
        ? (resolveWorkspaceMemberDisplayName(members, bot.ownerUserId) ?? null)
        : null,
    [bot, isOwner, members]
  );
  const [creatingMemberSession, setCreatingMemberSession] = useState(false);

  const botSessionId = (
    bot ? (isOwner ? bot.activeSessionId : (sharedMemberSession?.id ?? '')) : ''
  ) as SessionId;
  const ownerSession = useAtomValue(
    sessionMetaAtomFamily(botSessionId ? getSessionRoomId(botSessionId) : '')
  );
  const activeSession = !bot
    ? undefined
    : isOwner
      ? ownerSession
      : (sharedMemberSession ?? ownerSession);
  const { machine: sessionMachine } = useResolvedMachineMeta(
    bot?.machineId ?? activeSession?.machineId
  );
  const isLeftSidebarHidden = useAtomValue(mainPageAtWindowEdgeAtom);
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);

  const hasMacOSTitlebarInset = useMacWindowControlsOverPage();
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const headerStyle = useDesktopConversationHeaderStyle();
  const botChatRef = useRef<BotChatSurfaceHandle | null>(null);
  const childChatRefsMap = useRef<Map<string, SessionChatInterfaceHandle | null>>(new Map());
  const pendingChildPrefillRef = useRef<Map<string, string>>(new Map());

  const [toolbarContainer, setToolbarContainer] = useState<HTMLElement | null>(null);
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
  const activePanelSessionId = parsePanelSessionTabId(activePanelTabId);
  const activePanelSession: SessionMeta | null = activePanelSessionId
    ? (panelSessions.find((s) => s.id === activePanelSessionId) ?? null)
    : null;
  const activeThreadRootId = parseBotThreadPanelTabId(activePanelTabId);
  const activeViewerTab = viewerTabs.find((tab) => tab.id === activePanelTabId) ?? null;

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
      if (isMobile) {
        if (workspaceSlug) {
          void router.navigate({
            to: '/$workspaceName/sessions/$sessionId',
            params: { workspaceName: workspaceSlug, sessionId: id },
          });
        }
        return;
      }
      updatePanel((state) => openBotPanelSession(state, id));
      revealOverlay();
    },
    [isMobile, revealOverlay, router, updatePanel, workspaceSlug]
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

  const handleOpenExternalLink = useCallback(
    (rawHref: string, linkLabel?: string): boolean => {
      const trimmed = rawHref.trim();
      if (!trimmed || isMobile) return false;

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
      isMobile,
      upsertViewerTab,
      workspaceSlug,
    ]
  );

  const handleViewerUrlTabTitleChange = useCallback(
    (tabId: string, title: string) =>
      updatePanel((state) => renameBotPanelViewer(state, tabId, title)),
    [updatePanel]
  );

  const autoHealedMemberBotKeyRef = useRef<string | null>(null);

  const startOrResetMemberChatSession = useCallback(async (): Promise<boolean> => {
    if (!bot || isOwner || !currentUserId || creatingMemberSession) return false;
    setCreatingMemberSession(true);
    try {
      const previousSessionIds = new Set<SessionId>();
      if (sharedMemberSession?.id) previousSessionIds.add(sharedMemberSession.id);
      for (const stale of staleSharedMemberSessionsRef.current) previousSessionIds.add(stale.id);
      const { agentConfig: matchedConfig, fallbackAgentConfigId } = resolveBotAgentConfig(
        allExecutorConfigs,
        { machineId: bot.machineId, agentConfigId: bot.agentConfigId }
      );
      await createBotSession(createSession, {
        userId: currentUserId,
        machineId: bot.machineId,
        botId: bot.id,
        title: bot.name,
        contextKey: `member:${currentUserId}`,
        agentConfig: matchedConfig,
        fallbackAgentConfigId,
      });
      for (const previousSessionId of previousSessionIds) {
        void archiveSession(previousSessionId, { includeOpenedSessions: false }).catch(() => {});
      }
      return true;
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t('bot.shared.startChatFailed', 'Could not start a private chat with this Bot.')
      );
      return false;
    } finally {
      setCreatingMemberSession(false);
    }
  }, [
    allExecutorConfigs,
    archiveSession,
    bot,
    createSession,
    creatingMemberSession,
    currentUserId,
    isOwner,
    sharedMemberSession?.id,
    t,
  ]);

  // Auto-heal a teammate's existing shared-Bot chat when the Bot switches host machines.
  // Wait until both Bot catalog and session metadata finish hydrating so cold boot never
  // creates duplicate sessions before the already-created new-machine session arrives.
  useEffect(() => {
    if (
      !botsCatalogLoaded ||
      !metaCacheReady ||
      !bot ||
      bot.isArchived ||
      isOwner ||
      !canDirectChatBot ||
      !currentUserId ||
      sharedMemberSession ||
      staleSharedMemberSessions.length === 0 ||
      creatingMemberSession
    ) {
      return;
    }
    const healKey = `${bot.id}:${bot.machineId}`;
    if (autoHealedMemberBotKeyRef.current === healKey) return;
    autoHealedMemberBotKeyRef.current = healKey;
    void startOrResetMemberChatSession().then((created) => {
      if (!created) return;
      toast.info(
        t(
          'bot.shared.machineSwitchedToast',
          '{{name}} moved to a new machine. Started a fresh chat here.',
          { name: bot.name }
        )
      );
    });
  }, [
    bot,
    botsCatalogLoaded,
    canDirectChatBot,
    creatingMemberSession,
    currentUserId,
    isOwner,
    metaCacheReady,
    sharedMemberSession,
    staleSharedMemberSessions.length,
    startOrResetMemberChatSession,
    t,
  ]);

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
        kind: tab.type === 'url' ? 'browser' : 'pr',
        closeable: true,
      })),
    ];
  }, [isOwner, openedThreadTabs, panelSessions, showMemoryTab, t, viewerTabs]);

  const handleCloseSidePanelTab = useCallback(
    (tabId: string) => updatePanel((state) => closeBotPanelTab(state, tabId)),
    [updatePanel]
  );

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
    canDirectChatBot &&
    activeSession &&
    !canAccessBotSessionForUser(bot, activeSession, currentUserId).allowed
  );

  // Immediate UI revocation gate when the Bot owner switches a shared Bot back to private or archives it.
  if (bot && (!canDiscoverBot || isSessionAccessDenied)) {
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

  // Colleague Primary Bot guard: discoverable and @-mentionable, but direct chat is strictly forbidden.
  if (bot && canDiscoverBot && !canDirectChatBot) {
    const colleagueName = ownerDisplayName ?? bot.name;
    return (
      <BotAccessGate
        testId="bot-primary-direct-chat-blocked"
        icon={<ShieldCheck size={20} aria-hidden="true" />}
        title={t('bot.collab.primaryGuardTitle', "{{name}}'s personal assistant", {
          name: colleagueName,
        })}
        description={t(
          'bot.collab.primaryGuardDescription',
          'You can’t open a colleague’s personal chat directly. Mention @{{name}} from your own assistant to send a message or request help.',
          { name: colleagueName }
        )}
        actionLabel={
          workspaceSlug
            ? ownPrimaryBot
              ? t('bot.collab.primaryGuardGoToOwnBot', 'Go to my assistant to @mention')
              : t('bot.shared.backToWorkspace', 'Back to workspace')
            : undefined
        }
        onAction={
          workspaceSlug
            ? () => {
                if (ownPrimaryBot) {
                  void router.navigate({
                    to: '/$workspaceName/bots/$botId',
                    params: { workspaceName: workspaceSlug, botId: ownPrimaryBot.id },
                  });
                } else {
                  void router.navigate({
                    to: '/$workspaceName/chat',
                    params: { workspaceName: workspaceSlug },
                  });
                }
              }
            : undefined
        }
      />
    );
  }

  // First visit to a colleague's workspace-shared Specialist Bot before starting a private chat session.
  if (bot && !isOwner && !activeSession) {
    return (
      <div {...stylex.props(styles.sharedIntroShell)} data-testid="shared-bot-intro">
        <BotSessionTopBar
          botName={bot.name}
          avatarUrl={botAvatarUrl}
          ownerLabel={sharedOwnerLabel}
          machineName={sessionMachine?.name ?? null}
          leftSlot={leftSlot}
          xstyle={[
            isMobile ? styles.mobileHeader : headerStyle,
            !isMobile && isLeftSidebarHidden && hasMacOSTitlebarInset && styles.topBarMacInset,
            !isMobile && windowsCaptionPadStyle,
          ]}
        />
        <div {...stylex.props(styles.sharedIntroBody)}>
          <div {...stylex.props(styles.sharedIntroCard)}>
            {botAvatarUrl ? (
              <div {...stylex.props(styles.sharedIntroAvatarWrap)}>
                <img
                  src={botAvatarUrl}
                  alt={bot.name}
                  draggable={false}
                  {...stylex.props(styles.sharedIntroAvatarImg)}
                />
              </div>
            ) : (
              <LodyBotMascot size={72} />
            )}
            <h2 {...stylex.props(styles.sharedIntroName)}>{bot.name}</h2>
            {sharedOwnerLabel ? (
              <span {...stylex.props(styles.sharedIntroMetaPill)}>{sharedOwnerLabel}</span>
            ) : null}
            {bot.description ? (
              <p {...stylex.props(styles.sharedIntroDesc)}>{bot.description}</p>
            ) : null}
            <div {...stylex.props(styles.sharedIntroPrivacyNote)}>
              <ShieldCheck size={14} aria-hidden="true" />
              <span>
                {t('bot.shared.privateChatHint', 'Your chat history here is visible only to you.')}
              </span>
            </div>
            <Button
              variant="primary"
              disabled={creatingMemberSession}
              data-shared-bot-start-chat=""
              onClick={() => void startOrResetMemberChatSession()}
            >
              {creatingMemberSession ? (
                <Spinner size="small" />
              ) : (
                <MessageSquarePlus size={14} aria-hidden="true" />
              )}
              {t('bot.shared.startChatBtn', 'Start private chat')}
            </Button>
          </div>
        </div>
      </div>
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

  const botName = bot?.name ?? activeSession.title?.trim() ?? DEFAULT_BOT_NAME;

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

  const topBar = (
    <BotSessionTopBar
      botName={botName}
      avatarUrl={botAvatarUrl}
      ownerLabel={sharedOwnerLabel}
      machineName={sessionMachine?.name ?? null}
      onIdentityClick={
        isOwner
          ? () => {
              if (bot?.kind === 'specialist') {
                setSpecialistSettingsOpen(true);
                return;
              }
              openSettings('bot');
            }
          : undefined
      }
      identityTitle={
        isOwner
          ? bot?.kind === 'specialist'
            ? t('bot.specialist.editTitle', 'Specialist Bot Settings')
            : t('settings.tabs.bot', 'Assistant')
          : undefined
      }
      onNewConversation={
        bot
          ? () => {
              if (isOwner) {
                void resetBotConversation(bot, { workspaceSlug });
              } else {
                void startOrResetMemberChatSession();
              }
            }
          : undefined
      }
      newConversationLabel={t('bot.newConversation', 'New chat')}
      newConversationTitle={t(
        'bot.newConversationTooltip',
        'Start a fresh underlying conversation for this assistant'
      )}
      creatingNewConversation={isOwner ? creatingFreshBotSession : creatingMemberSession}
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
  );

  const chatSurface = (
    <BotChatSurface
      ref={botChatRef}
      session={activeSession}
      bot={bot}
      isVisible={true}
      syncEnabled={true}
      replyDraft={replyDraft}
      onClearReplyDraft={handleClearReplyDraft}
      onOpenThread={handleOpenThread}
      onNavigateSession={handleNavigatePanelSession}
      onRestoreSession={handleRestoreBotSession}
      onThreadHostStateChange={setThreadHostState}
      toolbarContainer={toolbarContainer}
      toolbarEndSlot={!isPanelOpen || overlayPanel ? panelToggleButton : null}
    />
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
            botId={bot?.id}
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
          ) : isOwner ? (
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
          ) : (
            <div {...stylex.props(styles.centerState)}>
              <div>
                {t('bot.memory.notFound', 'This Bot’s memory repository is not available.')}
              </div>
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
                syncEnabled={isChildActive && visible}
                isVisible={isChildActive && visible}
                isChildTab
                onNavigateSession={handleNavigatePanelSession}
                className={stylex.props(styles.rootFill).className}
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
              {topBar}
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
                topBar={topBar}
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
