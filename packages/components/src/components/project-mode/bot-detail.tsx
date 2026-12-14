import * as stylex from '@stylexjs/stylex';
import {
  DEFAULT_BOT_NAME,
  getSessionRoomId,
  parseBrowserAddress,
  type BotId,
  type CoordinatorReplyRef,
  type SessionId,
  type SessionMeta,
  type SessionPullRequestView,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Drawer } from '@lody/ui/drawer';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { Menu, PanelRight, SquareArrowOutUpRight } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  mainPageAtWindowEdgeAtom,
  showNavigationSidebarAtom,
} from '@/atoms';
import { docMetaCacheReadyAtom, sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { toggleMobileDrawerAtom } from '@/atoms/ui';
import { parseGitHubReferenceUrl } from '@/components/ai-gui/github-reference-link';
import { PrLinkProvider } from '@/components/ai-gui/pr-link-context';
import { DesktopSessionDetailLayout } from '@/components/sessions/desktop-session-detail-layout';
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
import { useIsMobile } from '@/hooks/use-mobile';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useResolvedMachineMeta } from '@/hooks/use-resolved-machine-meta';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useWorkspaceBotById, useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { isMacOSElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import { getPublicBrowserBridge } from '@/lib/electron-ipc-client';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import {
  useMacTrafficLightRowPadStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';
import {
  BotChatSurface,
  type BotChatSurfaceHandle,
  type BotThreadHostState,
} from './bot-chat-surface';
import { useResetBotConversation } from './bot-onboarding';
import {
  readCoordinatorReplyDraft,
  writeCoordinatorReplyDraft,
} from './coordinator-composer-draft';
import { CoordinatorConversationProvider } from './coordinator-conversation';
import {
  formatExternalUrlTabLabel,
  OwnedUrlViewer,
  PROJECT_BOARD_PANEL_TAB_ID,
  PROJECT_CONNECTORS_PANEL_TAB_ID,
  usePanelSessionMetas,
} from './coordinator-side-panel';
import {
  getCoordinatorThreadPanelTabId,
  parseCoordinatorThreadPanelTabId,
} from './coordinator-thread-model';
import { ConnectedCoordinatorThreadPanel } from './coordinator-thread-panel';
import { CoordinatorConnectorsPanel } from './coordinator-triggers-panel';
import { BotSessionTopBar } from './lody-bot-icon';
import { ProjectBoard } from './project-board';
import { SpecialistBotDialog } from './specialist-bot-dialog';

const SESSION_PANEL_TAB_PREFIX = 'session:';
const getPanelSessionTabId = (sessionId: SessionId): string =>
  `${SESSION_PANEL_TAB_PREFIX}${sessionId}`;
const parsePanelSessionTabId = (tabId: string | null): SessionId | null =>
  tabId && tabId.startsWith(SESSION_PANEL_TAB_PREFIX)
    ? (tabId.slice(SESSION_PANEL_TAB_PREFIX.length) as SessionId)
    : null;

type BotViewerTab =
  | {
      id: string;
      type: 'pr';
      repoFullName: string;
      prNumber: number;
      ownerSessionId: SessionId | null;
      label: string;
    }
  | {
      id: string;
      type: 'url';
      url: string;
      label: string;
    };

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
  topBarHeight: {
    height: 40,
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
  sideTabBar: {
    height: 40,
    flexShrink: 0,
  },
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

export interface BotDetailProps {
  /** First-class `BotId` from `/$workspaceName/bots/$botId` (also falls back to `activeSessionId`). */
  botId: BotId | string;
}

export function BotDetail({ botId }: BotDetailProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const isMobile = useIsMobile();
  const toggleMobileSidebar = useSetAtom(toggleMobileDrawerAtom);
  const { openSettings } = useOpenSettings();
  const { restoreSession } = useSessionActions();
  const { resetBotConversation, creating: creatingFreshBotSession } = useResetBotConversation();

  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const metaCacheReady = useAtomValue(docMetaCacheReadyAtom);
  const { loaded: botsCatalogLoaded } = useWorkspaceBotsCatalog();
  const bot = useWorkspaceBotById(botId);
  const botSessionId = (bot?.activeSessionId ?? botId) as SessionId;
  const activeSession = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(botSessionId)));
  const { machine: sessionMachine } = useResolvedMachineMeta(
    bot?.machineId ?? activeSession?.machineId
  );
  const isLeftSidebarHidden = useAtomValue(mainPageAtWindowEdgeAtom);
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);

  const isElectronFullscreen = useElectronFullscreen();
  const hasMacOSTitlebarInset = isMacOSElectronRenderer() && !isElectronFullscreen;
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const windowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle();
  const windowsCaptionBorderedRowPadStyle = useWindowsCaptionRowPadStyle({ bottomBorder: true });
  const macTrafficLightRowPadStyle = useMacTrafficLightRowPadStyle({
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });
  const macTrafficLightBorderedRowPadStyle = useMacTrafficLightRowPadStyle({
    bottomBorder: true,
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });

  const botChatRef = useRef<BotChatSurfaceHandle | null>(null);
  const childChatRefsMap = useRef<Map<string, SessionChatInterfaceHandle | null>>(new Map());
  const pendingChildPrefillRef = useRef<Map<string, string>>(new Map());

  const [toolbarContainer, setToolbarContainer] = useState<HTMLElement | null>(null);
  const [specialistSettingsOpen, setSpecialistSettingsOpen] = useState(false);

  // Right side panel state (desktop split pane / mobile drawer)
  const [isPanelOpen, setIsPanelOpen] = useState(!isMobile);
  const [panelRestoreSeq, setPanelRestoreSeq] = useState(0);
  const [activePanelTabId, setActivePanelTabId] = useState<string>(PROJECT_BOARD_PANEL_TAB_ID);
  const [panelSessionIds, setPanelSessionIds] = useState<SessionId[]>([]);
  const [openedThreadTabs, setOpenedThreadTabs] = useState<
    Array<{ threadRootId: string; previewHint?: string }>
  >([]);
  const [viewerTabs, setViewerTabs] = useState<BotViewerTab[]>([]);

  // Reply draft + thread host state
  const replyScope = currentWorkspaceId ? `${currentWorkspaceId}:${botSessionId}` : null;
  const [replyDraft, setReplyDraft] = useState<CoordinatorReplyRef | null>(() =>
    readCoordinatorReplyDraft(currentWorkspaceId, botSessionId)
  );
  const [hydratedReplyScope, setHydratedReplyScope] = useState<string | null>(replyScope);
  const [threadHostState, setThreadHostState] = useState<BotThreadHostState | null>(null);

  // Reset per-bot local panel state when switching between Bots
  const [stateBotId, setStateBotId] = useState<SessionId>(botSessionId);
  if (stateBotId !== botSessionId) {
    setStateBotId(botSessionId);
    setActivePanelTabId(PROJECT_BOARD_PANEL_TAB_ID);
    setPanelSessionIds([]);
    setOpenedThreadTabs([]);
    setViewerTabs([]);
    setThreadHostState(null);
    setHydratedReplyScope(replyScope);
    setReplyDraft(readCoordinatorReplyDraft(currentWorkspaceId, botSessionId));
    pendingChildPrefillRef.current.clear();
    if (!isMobile && !isPanelOpen) {
      setIsPanelOpen(true);
      setPanelRestoreSeq((seq) => seq + 1);
    }
  } else if (replyScope && hydratedReplyScope !== replyScope) {
    setHydratedReplyScope(replyScope);
    if (!replyDraft) {
      const restored = readCoordinatorReplyDraft(currentWorkspaceId, botSessionId);
      if (restored) setReplyDraft(restored);
    }
  }

  const panelSessions = usePanelSessionMetas(panelSessionIds);
  const activePanelSessionId = parsePanelSessionTabId(activePanelTabId);
  const activePanelSession: SessionMeta | null = activePanelSessionId
    ? (panelSessions.find((s) => s.id === activePanelSessionId) ?? null)
    : null;
  const activeThreadRootId = parseCoordinatorThreadPanelTabId(activePanelTabId);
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
      setPanelSessionIds((current) => (current.includes(id) ? current : [...current, id]));
      setActivePanelTabId(getPanelSessionTabId(id));
      setIsPanelOpen(true);
    },
    [isMobile, router, workspaceSlug]
  );

  const handleNavigateFullSession = useCallback(
    (target: SessionNavigationTarget) => {
      const targetId = (target.tabSessionId ?? target.sessionId) as SessionId;
      if (!targetId || !workspaceSlug) return;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: targetId },
      });
    },
    [router, workspaceSlug]
  );

  const handleCoordinatorNavigateSession = useCallback(
    (target: SessionNavigationTarget) => {
      const targetId = (target.tabSessionId ?? target.sessionId) as SessionId;
      if (!targetId || targetId === botSessionId) return;
      handleOpenPanelSession(targetId);
    },
    [botSessionId, handleOpenPanelSession]
  );

  const handleReplyToBubble = useCallback(
    (reply: CoordinatorReplyRef) => {
      writeCoordinatorReplyDraft(currentWorkspaceId, botSessionId, reply);
      setReplyDraft(reply);
      requestAnimationFrame(() => {
        botChatRef.current?.focusInput();
      });
    },
    [botSessionId, currentWorkspaceId]
  );

  const handleClearReplyDraft = useCallback(() => {
    writeCoordinatorReplyDraft(currentWorkspaceId, botSessionId, null);
    setReplyDraft(null);
  }, [botSessionId, currentWorkspaceId]);

  const handleOpenThread = useCallback((threadRootId: string, previewHint?: string) => {
    const tabId = getCoordinatorThreadPanelTabId(threadRootId);
    setOpenedThreadTabs((current) => {
      const existingIdx = current.findIndex((item) => item.threadRootId === threadRootId);
      if (existingIdx !== -1) {
        if (previewHint && !current[existingIdx]?.previewHint) {
          const next = [...current];
          next[existingIdx] = { ...current[existingIdx]!, previewHint };
          return next;
        }
        return current;
      }
      return [...current, { threadRootId, previewHint }];
    });
    setActivePanelTabId(tabId);
    setIsPanelOpen(true);
  }, []);

  const handleSendThreadReply = useCallback(
    async (prompt: string, replyTo: CoordinatorReplyRef): Promise<boolean> => {
      return (await botChatRef.current?.sendCoordinatorThreadReply(prompt, replyTo)) ?? false;
    },
    []
  );

  const handlePrefillPrompt = useCallback(
    (prompt: string, replyTo: CoordinatorReplyRef) => {
      writeCoordinatorReplyDraft(currentWorkspaceId, botSessionId, replyTo);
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

  const upsertViewerTab = useCallback((tab: BotViewerTab) => {
    setViewerTabs((current) => {
      const idx = current.findIndex((item) => item.id === tab.id);
      if (idx !== -1) return current;
      return [...current, tab];
    });
    setActivePanelTabId(tab.id);
    setIsPanelOpen(true);
  }, []);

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

  const handleViewerUrlTabTitleChange = useCallback((tabId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    setViewerTabs((current) => {
      const idx = current.findIndex((tab) => tab.id === tabId && tab.type === 'url');
      if (idx === -1 || current[idx]?.label === trimmed) return current;
      const next = [...current];
      const existing = next[idx];
      if (!existing || existing.type !== 'url') return current;
      next[idx] = { ...existing, label: trimmed };
      return next;
    });
  }, []);

  const sidePanelTabs = useMemo<SessionSidePanelTabItem[]>(() => {
    const prefix = t('projectMode.thread.tabPrefix', 'Thread');
    return [
      {
        id: PROJECT_BOARD_PANEL_TAB_ID,
        label: t('projectMode.board.title', 'All conversations'),
        kind: 'board',
        closeable: false,
      },
      {
        id: PROJECT_CONNECTORS_PANEL_TAB_ID,
        label: t('projectMode.triggers.headerLabel', 'Connectors'),
        kind: 'connectors',
        closeable: false,
      },
      ...openedThreadTabs.map((threadTab): SessionSidePanelTabItem => {
        const shortHint = threadTab.previewHint?.trim()
          ? threadTab.previewHint.trim().slice(0, 28)
          : '';
        return {
          id: getCoordinatorThreadPanelTabId(threadTab.threadRootId),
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
      })),
      ...viewerTabs.map((tab): SessionSidePanelTabItem => ({
        id: tab.id,
        label: tab.label,
        kind: tab.type === 'url' ? 'browser' : 'pr',
        closeable: true,
      })),
    ];
  }, [openedThreadTabs, panelSessions, t, viewerTabs]);

  const handleCloseSidePanelTab = useCallback(
    (tabId: string) => {
      if (tabId === PROJECT_BOARD_PANEL_TAB_ID || tabId === PROJECT_CONNECTORS_PANEL_TAB_ID) {
        return;
      }
      const threadRoot = parseCoordinatorThreadPanelTabId(tabId);
      if (threadRoot) {
        setOpenedThreadTabs((current) =>
          current.filter((item) => item.threadRootId !== threadRoot)
        );
      } else {
        const panelSid = parsePanelSessionTabId(tabId);
        if (panelSid) {
          setPanelSessionIds((current) => current.filter((id) => id !== panelSid));
        } else {
          setViewerTabs((current) => current.filter((tab) => tab.id !== tabId));
        }
      }
      if (activePanelTabId === tabId) {
        setActivePanelTabId(PROJECT_BOARD_PANEL_TAB_ID);
      }
    },
    [activePanelTabId]
  );

  const handleTogglePanel = useCallback(() => {
    setIsPanelOpen((open) => !open);
  }, []);

  const handleRestoreBotSession = useCallback(async () => {
    if (!activeSession) return;
    await restoreSession(activeSession.id);
  }, [activeSession, restoreSession]);

  // Keep panel tabs clean if the underlying session disappears
  useEffect(() => {
    if (
      activePanelTabId !== PROJECT_BOARD_PANEL_TAB_ID &&
      activePanelTabId !== PROJECT_CONNECTORS_PANEL_TAB_ID &&
      !sidePanelTabs.some((tab) => tab.id === activePanelTabId)
    ) {
      setActivePanelTabId(PROJECT_BOARD_PANEL_TAB_ID);
    }
  }, [activePanelTabId, sidePanelTabs]);

  if (!activeSession || (botsCatalogLoaded && bot?.isArchived)) {
    if (!metaCacheReady || !botsCatalogLoaded) {
      return (
        <div {...stylex.props(styles.centerState)}>
          <Spinner />
        </div>
      );
    }
    return (
      <div {...stylex.props(styles.centerState)}>
        <div {...stylex.props(styles.centerTitle)}>
          {t('sessions.notFound.title', "This session isn't here")}
        </div>
        <div>
          {t(
            'sessions.notFound.description',
            'It may have been deleted, or the link that opened it is out of date.'
          )}
        </div>
        {workspaceSlug ? (
          <Button
            variant="primary"
            size="small"
            onClick={() => {
              void router.navigate({
                to: '/$workspaceName/bots/new',
                params: { workspaceName: workspaceSlug },
              });
            }}
          >
            {t('settings.bot.startSetup', 'Set up assistant')}
          </Button>
        ) : null}
      </div>
    );
  }

  const botName = bot?.name ?? activeSession.title?.trim() ?? DEFAULT_BOT_NAME;
  const botAvatarUrl = bot?.avatarUrl ?? null;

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

  const topBar = (
    <BotSessionTopBar
      botName={botName}
      avatarUrl={botAvatarUrl}
      machineName={sessionMachine?.name ?? null}
      onIdentityClick={() => {
        if (bot?.kind === 'specialist') {
          setSpecialistSettingsOpen(true);
          return;
        }
        openSettings('bot');
      }}
      identityTitle={
        bot?.kind === 'specialist'
          ? t('bot.specialist.editTitle', 'Specialist Bot Settings')
          : t('settings.tabs.bot', 'Assistant')
      }
      onNewConversation={
        bot
          ? () => {
              void resetBotConversation(bot, { workspaceSlug });
            }
          : undefined
      }
      newConversationLabel={t('bot.newConversation', 'New chat')}
      newConversationTitle={t(
        'bot.newConversationTooltip',
        'Start a fresh underlying conversation for this assistant'
      )}
      creatingNewConversation={creatingFreshBotSession}
      leftSlot={leftSlot}
      rightSlot={<div ref={setToolbarContainer} {...stylex.props(styles.panelToolbarHost)} />}
      xstyle={[
        styles.topBarHeight,
        !isMobile && isLeftSidebarHidden && hasMacOSTitlebarInset && styles.topBarMacInset,
        !isMobile && macTrafficLightRowPadStyle,
        !isMobile && windowsCaptionRowPadStyle,
        !isMobile && !isPanelOpen && windowsCaptionPadStyle,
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
      onNavigateSession={handleCoordinatorNavigateSession}
      onRestoreSession={handleRestoreBotSession}
      onThreadHostStateChange={setThreadHostState}
      toolbarContainer={toolbarContainer}
      toolbarEndSlot={!isPanelOpen || isMobile ? panelToggleButton : null}
    />
  );

  const renderPanelContent = (visible: boolean) => (
    <>
      <div
        {...stylex.props(
          styles.absoluteFill,
          activePanelTabId !== PROJECT_BOARD_PANEL_TAB_ID && styles.hidden
        )}
        aria-hidden={activePanelTabId !== PROJECT_BOARD_PANEL_TAB_ID}
      >
        <ProjectBoard
          coordinatorSessionId={activeSession.id}
          onOpenSession={handleOpenPanelSession}
          onOpenPr={(ownerId, pr) => {
            handleOpenOwnedPrTab(ownerId as SessionId, pr);
          }}
          onSendCoordinatorPrompt={handleSendTaskCardPrompt}
          onPrefillCoordinatorPrompt={handlePrefillTaskCardPrompt}
          hideTitle
        />
      </div>

      <div
        {...stylex.props(
          styles.absoluteFill,
          activePanelTabId !== PROJECT_CONNECTORS_PANEL_TAB_ID && styles.hidden
        )}
        aria-hidden={activePanelTabId !== PROJECT_CONNECTORS_PANEL_TAB_ID}
      >
        <CoordinatorConnectorsPanel
          coordinatorSessionId={activeSession.id}
          botId={bot?.id}
          machineId={activeSession.machineId}
          active={visible && activePanelTabId === PROJECT_CONNECTORS_PANEL_TAB_ID}
        />
      </div>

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
            <ConnectedCoordinatorThreadPanel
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
              onNavigateSession={handleCoordinatorNavigateSession}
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
                onNavigateSession={handleNavigateFullSession}
                className={stylex.props(styles.rootFill).className}
              />
            </div>
          );
        })}

      {!isMobile &&
        viewerTabs.map((tab) => {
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
  const defaultSizes = isWideSideTab ? { main: 60, sidebar: 40 } : { main: 75, sidebar: 25 };

  const desktopSecondaryPanel = (
    <div {...stylex.props(styles.sidePanelShell)}>
      <SessionSidePanelTabBar
        tabs={sidePanelTabs}
        activeTabId={activePanelTabId}
        onTabSelect={(tabId) => {
          setActivePanelTabId(tabId);
          setIsPanelOpen(true);
        }}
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
              title={t('projectMode.panelSession.openFull', 'Open as a full conversation')}
              aria-label={t('projectMode.panelSession.openFull', 'Open as a full conversation')}
              onClick={() => handleNavigateFullSession({ sessionId: activePanelSession.id })}
            >
              <SquareArrowOutUpRight size={14} aria-hidden="true" />
            </Button>
          ) : undefined
        }
        endSlot={panelToggleButton}
        xstyle={[
          styles.sideTabBar,
          macTrafficLightBorderedRowPadStyle,
          windowsCaptionBorderedRowPadStyle,
          windowsCaptionPadStyle,
        ]}
      />
      <div {...stylex.props(styles.sidePanelBody)}>{renderPanelContent(isPanelOpen)}</div>
    </div>
  );

  return (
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
      canOpenPrTab={(target) => !isMobile && target.provider === 'github'}
    >
      <CoordinatorConversationProvider
        coordinatorSessionId={activeSession.id}
        onOpenTask={handleOpenPanelSession}
        onOpenPr={(ownerId, pr) => {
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
            <Drawer.Root open={isPanelOpen} onOpenChange={setIsPanelOpen}>
              <Drawer.Content side="bottom" xstyle={styles.mobileDrawerContent}>
                <div {...stylex.props(styles.mobileDrawerTabs)}>
                  <Button
                    size="small"
                    variant={activePanelTabId === PROJECT_BOARD_PANEL_TAB_ID ? 'primary' : 'ghost'}
                    onClick={() => setActivePanelTabId(PROJECT_BOARD_PANEL_TAB_ID)}
                  >
                    {t('projectMode.board.title', 'All conversations')}
                  </Button>
                  <Button
                    size="small"
                    variant={
                      activePanelTabId === PROJECT_CONNECTORS_PANEL_TAB_ID ? 'primary' : 'ghost'
                    }
                    onClick={() => setActivePanelTabId(PROJECT_CONNECTORS_PANEL_TAB_ID)}
                  >
                    {t('projectMode.triggers.headerLabel', 'Connectors')}
                  </Button>
                  {activeThreadRootId ? (
                    <Button size="small" variant="primary" onClick={() => undefined}>
                      {t('projectMode.thread.tabPrefix', 'Thread')}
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
          <div {...stylex.props(styles.rootFill)}>
            <DesktopSessionDetailLayout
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

        {bot?.kind === 'specialist' ? (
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
      </CoordinatorConversationProvider>
    </PrLinkProvider>
  );
}
