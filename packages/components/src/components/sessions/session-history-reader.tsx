import { useSessionSharing } from '@/hooks/use-session-sharing';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { userAtom } from '@/atoms';
import { useSessionAccess } from '@/hooks/use-session-access';
import { chatLandingSessionStateAtomFamily } from '@/atoms/local-storage-cache';
import { buildChatLandingDraftKey } from '@/atoms/chat-landing-draft';
import { mainPageAtWindowEdgeAtom, showNavigationSidebarAtom } from '@/atoms/layout-state';
import { buildSessionMentionSlug } from '../mentions/mention-session-source';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';
import { isContainedSession, isSessionReadShared } from '@/lib/session-visibility';
import { SessionAccessControl } from '../session-sharing';
import type { SessionSharingState } from '@/lib/session-sharing';
import { useRouter } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { ArrowLeft, AtSign, Eye, Layers } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Dialog } from '@/ui/dialog';
import { Menu } from '@lody/ui/menu';
import { useSessionActions } from '@/hooks/use-session-actions';
import {
  isSessionDeleteDeniedError,
  useCanPermanentlyDeleteSession,
} from '@/hooks/use-session-delete-guard';
import { ScrollArea } from '@lody/ui/scroll-area';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  buildConversationMarkdown,
  buildPinnedSectionLayout,
  getSessionRoomId,
  normalizePinSection,
  planNewPinSectionOrderKey,
  planPinnedSessionMove,
  resolveProjectGitHubRepo,
  resolveSessionEffectiveUnreadAt,
  resolveSessionHistoryBackendKind,
  type MachineId,
  type PinSection,
  type RoostHistorySyncState,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { buildSessionLink } from '@lody/shared/session-link';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  archivedChildSessionsAtomFamily,
  archivedSideSessionsAtomFamily,
  childSessionsAtomFamily,
  sessionMetaAtomFamily,
  sessionMetaCacheAtom,
  sideSessionsAtomFamily,
} from '@/atoms/doc-meta';
import { pinSectionsHiddenAtom } from '@/atoms/sidebar-state';
import { useOptionalWorkspacePinSections } from '@/hooks/use-pin-section-actions';
import { useSessionFollowsParent } from '@/hooks/use-session-follows-parent';
import { useStatusViewWritable } from '@/hooks/use-status-view-writable';
import { writeWorkspacePinSection } from '@/lib/workspace-catalog-write';
import {
  PinSectionNameDialog,
  resolveSessionPinSectionId,
  type PinSectionNameDialogTarget,
  type SidebarPinSectionMenu,
} from '../pin-section-menu';
import { pinSectionKey } from '../pinned-rows-dnd';
import { sessionLiveStatusAtomFamily } from '@/atoms/presence';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useConversationTail, useConversationVersion } from '@/hooks/use-conversation-view';
import { usePlaintextCopy } from '@/hooks/use-plaintext-copy';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { readConversationCopySource } from '@/lib/conversation-copy-source';
import { describeCopiedConversation } from '@/lib/describe-copied-conversation';
import { buildAppSessionUrl } from '@/lib/session-app-url';
import { getPullRequestNumber, getSessionGitHubState } from '@/lib/session-github-state';
import { formatExplicitSessionTabSearch, isSessionTabClosed } from '@/lib/session-tab-url';
import { openExternalUrl } from '@/lib/native-browser';
import { toast } from '@/lib/toast';
import SessionChatStream from '../ai-gui';
import { WorkspaceUserImageBlock, WorkspaceSessionFileGroup } from '../ai-gui/view';
import { SessionReadonlyContext } from '../ai-gui/session-readonly-context';
import { isMacOSElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import {
  WINDOW_DRAG_EXEMPT_CLASS,
  useMacTrafficLightRowPadStyle,
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';
import { isNativeAppShell } from '@/lib/native-platform';
import { copyTextToClipboard } from '@/lib/clipboard';
import {
  composerSurfaceStyles,
  getSessionChatInputAreaShellClassName,
} from '@/components/chat/composer-surface';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { SidebarHistoryControls } from '../sidebar-history-controls';
import { AskUserQuestionCard } from './ask-user-question-card';
import {
  findPendingAskUserQuestions,
  isSessionAwaitingPendingQuestions,
  RequestQueueStrip,
  usePendingRequestQueue,
} from './pending-permission-queue';
import { SessionHeaderMenu } from './session-chat-interface';
import { SessionInfoBar } from './session-info-bar';
import { SessionTabBar } from './session-tab-bar';
import type { DraftSessionTab } from '@/lib/session-draft-tabs';

const EMPTY_DRAFT_TABS: DraftSessionTab[] = [];

const styles = stylex.create({
  page: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    height: '100%',
    backgroundColor: colors.background,
  },
  topBarHeight: {
    height: '44px',
  },
  topBarMacInset: {
    paddingInlineStart: '4.5rem',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
    minHeight: `calc(${space[6]} * 2)`,
    boxSizing: 'border-box',
    paddingBlock: space[2],
    paddingInline: space[3],
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  nativeHeader: {
    paddingTop: `calc(${space[2]} + var(--safe-area-top, 0px))`,
    paddingLeft: `calc(${space[3]} + var(--safe-area-left, 0px))`,
    paddingRight: `calc(${space[3]} + var(--safe-area-right, 0px))`,
  },
  trafficLightInset: { paddingLeft: `calc(${space[8]} * 2 + ${space[4]})` },
  title: {
    margin: 0,
    minWidth: 0,
    flexGrow: 1,
    fontSize: text.bodySize,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  headerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  notice: {
    margin: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
  },
  stream: { flexGrow: 1, minHeight: 0 },
  readonlyComposer: {
    gap: space[2],
    userSelect: 'none',
    cursor: 'default',
  },
  readonlyComposerBody: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: '32px',
    paddingInline: space[1],
    color: colors.secondaryLabel,
    cursor: 'not-allowed',
  },
  readonlyComposerText: {
    margin: 0,
    flexGrow: 1,
    minWidth: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  readonlyComposerFooter: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
  },
  readonlyComposerIcon: { width: 15, height: 15, flexShrink: 0, color: colors.secondaryLabel },
  buttonGlyph: { width: 14, height: 14, flexShrink: 0 },
  pendingQuestionScroll: {
    flexShrink: 0,
    marginInline: space[3],
    marginBottom: space[2],
    maxHeight: 'min(50dvh, 420px)',
  },
  pendingQuestionViewport: {
    overscrollBehavior: 'contain',
  },
});

const attachments = {
  renderImage: (entry: ComponentProps<typeof WorkspaceUserImageBlock>['entry']) => (
    <WorkspaceUserImageBlock entry={entry} />
  ),
  renderFiles: (
    files: ComponentProps<typeof WorkspaceSessionFileGroup>['files'],
    sessionId: SessionId
  ) => <WorkspaceSessionFileGroup files={files} sessionId={sessionId} />,
};

function ReadonlyPendingAskUserQuestions({
  sessionId,
  history,
}: {
  sessionId: SessionId;
  history: NonNullable<ComponentProps<typeof SessionChatStream>['view']>;
}) {
  // Mounted only while awaiting user input so idle read-only sessions hold no
  // tail hydration lease and scan nothing.
  const { availableTurns } = useConversationTail(history, { extendToLastUserTurn: true });
  const pendingQuestions = useMemo(
    () => findPendingAskUserQuestions(availableTurns),
    [availableTurns]
  );
  const { current, position } = usePendingRequestQueue(
    pendingQuestions,
    (entry) => entry.permission.requestId
  );
  if (!current) return null;

  return (
    <ScrollArea
      className={stylex.props(styles.pendingQuestionScroll).className}
      viewportClassName={stylex.props(styles.pendingQuestionViewport).className}
    >
      <ConversationColumn>
        <RequestQueueStrip position={position} />
        <AskUserQuestionCard
          key={`${sessionId}:${current.permission.requestId}`}
          meta={current.askQuestionMeta}
          mode={{ kind: 'readonly_pending' }}
        />
      </ConversationColumn>
    </ScrollArea>
  );
}

/** Existing document/attachment readers only; no composer, machine catalogs or RPC hooks. */
export function SessionHistoryView({
  sessionId,
  workspaceId,
  showSenderIdentity = false,
  title,
  parentSession,
  activeSession,
  childSessions,
  closedConversations,
  history,
  awaitingUser = false,
  ready,
  onCopy,
  onCopyUrl,
  onCopyDeepLink,
  onBack,
  conversations,
  onSelect,
  leftSlot,
  nativeApp = false,
  reserveMacTrafficLightInset = false,
  requiresMachine = false,
  historyOpenFailed = false,
  historySync,
  machineName,
  machineOnlineStatus = 'unknown',
  onReference,
  onTogglePin,
  pinned = false,
  pinSectionMenu,
  pinSectionTargetId,
  onMarkUnread,
  onDelete,
  sharing,
}: {
  sessionId: SessionId;
  workspaceId?: WorkspaceId | null;
  showSenderIdentity?: boolean;
  title: string;
  parentSession?: SessionMeta | null;
  activeSession?: SessionMeta | null;
  childSessions?: readonly SessionMeta[];
  closedConversations?: readonly SessionMeta[];
  history: ComponentProps<typeof SessionChatStream>['view'];
  awaitingUser?: boolean;
  ready: boolean;
  onCopy?: () => void;
  onCopyUrl?: () => void;
  onCopyDeepLink?: () => void;
  onBack?: () => void;
  conversations?: readonly SessionMeta[];
  onSelect?: (id: SessionId) => void;
  leftSlot?: ReactNode;
  nativeApp?: boolean;
  reserveMacTrafficLightInset?: boolean;
  requiresMachine?: boolean;
  historyOpenFailed?: boolean;
  historySync?: RoostHistorySyncState;
  machineName?: string;
  machineOnlineStatus?: 'online' | 'offline' | 'unknown';
  onReference?: () => void;
  onTogglePin?: () => void;
  pinned?: boolean;
  pinSectionMenu?: SidebarPinSectionMenu;
  pinSectionTargetId?: string;
  onMarkUnread?: () => void;
  onDelete?: () => void;
  sharing?: SessionSharingState;
}) {
  const { t } = useTranslation();
  const windowDragStyle = useWindowDragRegionStyle();
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const windowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle();
  const macTrafficLightRowPadStyle = useMacTrafficLightRowPadStyle({
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });

  const fallbackSession = useMemo<SessionMeta>(
    () => ({
      id: sessionId,
      userId: '',
      title,
      machineId: (sharing?.machineId ?? '') as MachineId,
      cliType: 'builtin',
      agentType: 'claude',
      createdAt: '',
    }),
    [sessionId, title, sharing?.machineId]
  );

  const resolvedParentSession = parentSession ?? conversations?.[0] ?? fallbackSession;
  const resolvedChildSessions = useMemo(
    () => (childSessions ? [...childSessions] : conversations ? conversations.slice(1) : []),
    [childSessions, conversations]
  );
  const resolvedClosedConversations = useMemo(
    () => (closedConversations ? [...closedConversations] : []),
    [closedConversations]
  );
  const headerSession = activeSession ?? resolvedParentSession;
  // A newer cut may be unavailable after unsharing. Describe what is visible
  // without inferring revocation from a failed sync or changing its retry state.
  const showingRetainedHistory =
    sessionId.startsWith('ps1_') &&
    ready &&
    !!history?.turnCount &&
    !requiresMachine &&
    !historyOpenFailed &&
    historySync?.source === 'streams' &&
    historySync.phase === 'retrying' &&
    historySync.httpStatus === undefined &&
    !historySync.newerVersionPending;

  const workspaceArchived = resolvedParentSession.isArchived === true;
  const allClosed =
    isSessionTabClosed(resolvedParentSession, workspaceArchived) &&
    resolvedChildSessions.every((child) => isSessionTabClosed(child, workspaceArchived));
  const tabBarParentSession =
    resolvedParentSession.isTabClosed === true &&
    (resolvedParentSession.id === sessionId || allClosed)
      ? { ...resolvedParentSession, isTabClosed: false }
      : resolvedParentSession;

  const tabBarChildSessions = useMemo(() => {
    const openChildren = resolvedChildSessions.filter(
      (child) => !isSessionTabClosed(child, workspaceArchived)
    );
    if (
      sessionId !== resolvedParentSession.id &&
      !openChildren.some((child) => child.id === sessionId)
    ) {
      const activeClosed =
        resolvedClosedConversations.find((child) => child.id === sessionId) ??
        resolvedChildSessions.find((child) => child.id === sessionId);
      if (activeClosed) {
        return [...openChildren, { ...activeClosed, isTabClosed: false, isArchived: false }];
      }
    }
    return openChildren;
  }, [
    resolvedChildSessions,
    resolvedClosedConversations,
    resolvedParentSession.id,
    sessionId,
    workspaceArchived,
  ]);

  const closedForPopover = useMemo(() => {
    const visibleIds = new Set<string>([
      ...(isSessionTabClosed(tabBarParentSession, workspaceArchived)
        ? []
        : [tabBarParentSession.id]),
      ...tabBarChildSessions.map((child) => child.id),
    ]);
    return resolvedClosedConversations.filter((item) => !visibleIds.has(item.id));
  }, [resolvedClosedConversations, tabBarChildSessions, tabBarParentSession, workspaceArchived]);

  const mobileSwitchableConversations = useMemo(() => {
    const seen = new Set<string>();
    const list: SessionMeta[] = [];
    for (const item of [
      resolvedParentSession,
      ...resolvedChildSessions,
      ...resolvedClosedConversations,
    ]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      list.push(item);
    }
    return list;
  }, [resolvedParentSession, resolvedChildSessions, resolvedClosedConversations]);

  const { latestPrView, latestPr } = useMemo(
    () => getSessionGitHubState(headerSession),
    [headerSession]
  );
  const infoBarPr =
    latestPr && latestPrView ? { ...latestPr, status: latestPrView.displayStatus } : latestPr;
  const infoBarProjectName = useMemo(
    () =>
      resolveProjectGitHubRepo(headerSession.project) ??
      headerSession.repoFullName ??
      sharing?.projectName ??
      null,
    [headerSession.project, headerSession.repoFullName, sharing?.projectName]
  );
  const infoBarBranch = headerSession.branchName?.trim() || null;
  const infoBarMachine = useMemo(() => {
    const trimmedName = machineName?.trim();
    if (!trimmedName) return null;
    return {
      machineId: (headerSession.machineId || 'readonly-machine') as MachineId,
      name: trimmedName,
      onlineStatus: machineOnlineStatus,
    };
  }, [headerSession.machineId, machineName, machineOnlineStatus]);

  const headerRight = (
    <div {...stylex.props(styles.headerRight)}>
      {sharing && <SessionAccessControl state={sharing} />}
      <SessionHeaderMenu
        key={`${workspaceId ?? ''}:${sessionId}`}
        session={headerSession}
        machineName={machineName}
        sharing={sharing}
        pinned={pinned}
        onTogglePin={onTogglePin}
        pinSectionMenu={pinSectionMenu}
        pinSectionTargetId={pinSectionTargetId}
        onMarkUnread={onMarkUnread}
        onDelete={onDelete}
        onCopyConversationHistory={onCopy && ready ? onCopy : undefined}
        onCopyUrl={onCopyUrl}
        onCopyDeepLink={onCopyDeepLink}
        pullRequest={
          latestPr?.url
            ? {
                url: latestPr.url,
                number: getPullRequestNumber(latestPr) ?? null,
                status: latestPrView?.displayStatus ?? latestPr.status,
                onOpen: () => {
                  void openExternalUrl(latestPr.url);
                },
              }
            : undefined
        }
        readOnly
        compact={Boolean(onBack)}
        t={t}
      />
    </div>
  );

  return (
    <section {...stylex.props(styles.page)}>
      {onBack ? (
        <header
          {...stylex.props(
            styles.header,
            nativeApp && styles.nativeHeader,
            reserveMacTrafficLightInset && styles.trafficLightInset,
            windowDragStyle,
            !nativeApp && windowsCaptionPadStyle
          )}
        >
          <Button
            variant="ghost"
            icon
            className={WINDOW_DRAG_EXEMPT_CLASS}
            aria-label={t('common.back')}
            onClick={onBack}
          >
            <ArrowLeft />
          </Button>
          <h1 {...stylex.props(styles.title)}>{title}</h1>
          {mobileSwitchableConversations.length > 1 && onSelect ? (
            <Menu.Root>
              <Menu.Trigger
                render={
                  <Button
                    variant="ghost"
                    icon
                    className={WINDOW_DRAG_EXEMPT_CLASS}
                    aria-label={t('sessions.historyConversations')}
                  >
                    <Layers {...stylex.props(styles.buttonGlyph)} />
                  </Button>
                }
              />
              <Menu.Content align="end">
                {mobileSwitchableConversations.map((item) => (
                  <Menu.Item key={item.id} onClick={() => onSelect(item.id)}>
                    {item.title || t('sessions.untitled')}
                  </Menu.Item>
                ))}
              </Menu.Content>
            </Menu.Root>
          ) : null}
          {headerRight}
        </header>
      ) : (
        <SessionTabBar
          as="header"
          variant="session"
          readOnly
          parentSession={tabBarParentSession}
          childSessions={tabBarChildSessions}
          draftTabs={EMPTY_DRAFT_TABS}
          archivedChildSessions={closedForPopover}
          activeTabSessionId={sessionId}
          onTabSelect={(tabId) => {
            onSelect?.(tabId as SessionId);
          }}
          onTabRestore={
            closedForPopover.length > 0 && onSelect
              ? (id) => {
                  onSelect(id);
                }
              : undefined
          }
          leftSlot={leftSlot}
          rightSlot={headerRight}
          xstyle={[
            styles.topBarHeight,
            reserveMacTrafficLightInset && styles.topBarMacInset,
            !nativeApp && macTrafficLightRowPadStyle,
            !nativeApp && windowsCaptionRowPadStyle,
            !nativeApp && windowsCaptionPadStyle,
          ]}
        />
      )}
      {ready && (
        <span
          hidden
          data-window-session-ready={sessionId}
          data-window-requires-stream={history?.turnCount ? 'true' : undefined}
        />
      )}
      {requiresMachine || historyOpenFailed ? (
        <p role="status" {...stylex.props(styles.notice)}>
          {historyOpenFailed
            ? t('sessions.historySync.openFailed')
            : t('sessions.historyRequiresMachine')}
        </p>
      ) : (
        <SessionReadonlyContext.Provider value={attachments}>
          <SessionChatStream
            key={sessionId}
            sessionId={sessionId}
            workspaceId={workspaceId}
            showSenderIdentity={showSenderIdentity}
            view={history}
            className={stylex.props(styles.stream).className}
            emptyState={
              <p {...stylex.props(styles.notice)}>
                {ready ? t('sharing.empty') : t('common.loading')}
              </p>
            }
          />
        </SessionReadonlyContext.Provider>
      )}
      {!requiresMachine && !historyOpenFailed && awaitingUser && history ? (
        <ReadonlyPendingAskUserQuestions key={sessionId} sessionId={sessionId} history={history} />
      ) : null}
      <SessionInfoBar
        status={null}
        machine={infoBarMachine}
        compactMachineInfo={nativeApp || Boolean(onBack)}
        projectName={infoBarProjectName}
        branch={nativeApp || Boolean(onBack) ? null : infoBarBranch}
        pr={infoBarPr}
        onOpenPr={latestPr?.url ? () => void openExternalUrl(latestPr.url) : undefined}
        historySync={showingRetainedHistory ? undefined : historySync}
        protectFromEdgeBackZone={nativeApp}
      />
      <footer
        className={getSessionChatInputAreaShellClassName({
          protectFromEdgeBackZone: nativeApp,
        })}
      >
        <ConversationColumn>
          <div
            {...stylex.props(
              composerSurfaceStyles.sessionSurface,
              composerSurfaceStyles.composerElevation,
              styles.readonlyComposer
            )}
          >
            <div {...stylex.props(styles.readonlyComposerBody)}>
              <Eye {...stylex.props(styles.readonlyComposerIcon)} aria-hidden="true" />
              <p role="status" {...stylex.props(styles.readonlyComposerText)}>
                {showingRetainedHistory
                  ? t(
                      'sessions.access.retainedHistory',
                      'This conversation is read-only. Only previously synced messages are shown.'
                    )
                  : t('sessions.access.readonlyComposer', 'This conversation is read-only')}
              </p>
            </div>
            {onReference ? (
              <div {...stylex.props(styles.readonlyComposerFooter)}>
                <Button variant="secondary" size="small" onClick={onReference}>
                  <AtSign {...stylex.props(styles.buttonGlyph)} aria-hidden="true" />
                  {t('sessions.access.reference')}
                </Button>
              </div>
            ) : null}
          </div>
        </ConversationColumn>
      </footer>
    </section>
  );
}

export function SessionHistoryReader({
  rootSessionId,
  sessionId,
  onMobileBack,
  onMobilePresented,
}: {
  rootSessionId: SessionId;
  sessionId: SessionId;
  onMobileBack?: () => void;
  onMobilePresented?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const store = useStore();
  const sessionAccess = useSessionAccess();
  const {
    members,
    isMultiMember,
    isLoading: membersLoading,
    error: membersError,
    retry: retryMembers,
  } = useWorkspaceMembers();
  const sharingResolver = useSessionSharing({
    members,
    membersLoading,
    membersError,
    retryMembers,
  });
  const accountId = useWorkspaceLocalAccountId();
  const router = useRouter();
  const fullscreen = useElectronFullscreen();
  const nativeApp = isNativeAppShell();
  const isLeftSidebarHidden = useAtomValue(mainPageAtWindowEdgeAtom);
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const rootMeta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(rootSessionId)));
  const meta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const rawChildren = useAtomValue(childSessionsAtomFamily(rootSessionId));
  const rawArchivedChildren = useAtomValue(archivedChildSessionsAtomFamily(rootSessionId));
  const rawSideSessions = useAtomValue(sideSessionsAtomFamily(rootSessionId));
  const rawArchivedSideSessions = useAtomValue(archivedSideSessionsAtomFamily(rootSessionId));
  const containedChildren = useMemo(
    () => rawChildren.filter((child) => isContainedSession(child, rootMeta)),
    [rawChildren, rootMeta]
  );
  const containedArchivedChildren = useMemo(
    () => rawArchivedChildren.filter((child) => isContainedSession(child, rootMeta)),
    [rawArchivedChildren, rootMeta]
  );
  const containedSideSessions = useMemo(
    () => rawSideSessions.filter((child) => isContainedSession(child, rootMeta)),
    [rawSideSessions, rootMeta]
  );
  const containedArchivedSideSessions = useMemo(
    () => rawArchivedSideSessions.filter((child) => isContainedSession(child, rootMeta)),
    [rawArchivedSideSessions, rootMeta]
  );
  const isWorkspaceArchived = rootMeta?.isArchived === true;
  const workspaceSideSessions = useMemo(
    () =>
      isWorkspaceArchived
        ? [...containedSideSessions, ...containedArchivedSideSessions].sort((left, right) =>
            left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
          )
        : containedSideSessions,
    [isWorkspaceArchived, containedSideSessions, containedArchivedSideSessions]
  );
  const tabChildSessions = useMemo(
    () =>
      isWorkspaceArchived
        ? [
            ...containedChildren,
            ...containedArchivedChildren,
            ...workspaceSideSessions,
          ].sort((left, right) =>
            left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
          )
        : containedChildren,
    [isWorkspaceArchived, containedChildren, containedArchivedChildren, workspaceSideSessions]
  );
  const closedConversations = useMemo(() => {
    const mainAndTopTabs = [
      ...(rootMeta ? [rootMeta] : []),
      ...containedChildren,
      ...containedArchivedChildren,
    ];
    const all = [...mainAndTopTabs, ...workspaceSideSessions];
    const closed = all.filter((item) => isSessionTabClosed(item, isWorkspaceArchived));
    const closedMainAndTopTabs = mainAndTopTabs.filter((item) =>
      isSessionTabClosed(item, isWorkspaceArchived)
    );
    if (
      isWorkspaceArchived &&
      rootMeta &&
      closedMainAndTopTabs.length === mainAndTopTabs.length
    ) {
      return closed.filter((item) => item.id !== rootMeta.id);
    }
    return closed;
  }, [
    rootMeta,
    containedChildren,
    containedArchivedChildren,
    workspaceSideSessions,
    isWorkspaceArchived,
  ]);

  const backend = meta ? resolveSessionHistoryBackendKind(meta) : null;
  const onlineStatus = useMachineOnlineStatus(meta?.machineId);
  const canReadThroughStreams =
    backend === 'roost' &&
    runtime?.cloudStreamsEnabled &&
    (runtime.contentMode === 'plaintext' || runtime.contentMode === 'e2ee');
  const machineUnavailable =
    backend === 'roost' && onlineStatus === 'offline' && !canReadThroughStreams;
  const { history, historySync, ready, synced, loadError } = useSessionDoc(sessionId, {
    enabled: !!backend && !machineUnavailable,
    // A private reader gets the Roost history key only. Never join the owner's control room.
    syncEnabled: !sessionId.startsWith('ps1_') && !!backend && !machineUnavailable,
  });
  const ownedHistory = runtime?.peekSessionStore?.(sessionId)?.history === history ? history : null;
  const historyReady =
    ready && ownedHistory !== null && (backend === 'roost' || ownedHistory.turnCount > 0 || synced);
  useConversationVersion(ownedHistory);
  const liveSessionStatus = useAtomValue(sessionLiveStatusAtomFamily(sessionId));
  const awaitingUser = isSessionAwaitingPendingQuestions(
    liveSessionStatus,
    meta?.awaitingUserSince
  );
  const exportAllowed = useWorkspaceFeature('export');
  const { run } = usePlaintextCopy(runtime, sessionId, exportAllowed);
  useEffect(() => {
    if (historyReady) onMobilePresented?.(rootSessionId);
  }, [onMobilePresented, historyReady, rootSessionId]);

  const copy = useCallback(() => {
    if (!runtime || !ownedHistory?.turnCount || !historyReady || !exportAllowed) return;
    void run(async (assertCurrent, admitOutput) => {
      const messages = await readConversationCopySource(runtime, sessionId, ownedHistory);
      assertCurrent();
      const source =
        [resolveProjectGitHubRepo(meta?.project) ?? meta?.repoFullName, meta?.branchName]
          .filter(Boolean)
          .join(' · ') || undefined;
      const last = messages.at(-1);
      const { markdown, stats } = buildConversationMarkdown({
        workspaceId: runtime.workspaceId,
        history: messages,
        title: meta?.title,
        source,
        incompleteFinalResponse:
          last?.role === 'assistant' && !last.finished
            ? t('sessions.copyContextIncomplete')
            : undefined,
      });
      await admitOutput();
      assertCurrent();
      await copyTextToClipboard(markdown);
      assertCurrent();
      toast.success(describeCopiedConversation(stats, t));
    }).catch(() => toast.error(t('sessions.copyConversationHistoryFailed')));
  }, [runtime, ownedHistory, historyReady, exportAllowed, run, sessionId, meta, t]);

  const copyLink = useCallback(
    async (format: 'https' | 'deeplink') => {
      try {
        if (!runtime?.workspaceId || !runtime.workspaceSlug) {
          throw new Error('Workspace is not ready');
        }
        await copyTextToClipboard(
          format === 'deeplink'
            ? buildSessionLink({ sessionId, workspaceId: runtime.workspaceId })
            : buildAppSessionUrl(runtime.workspaceSlug, sessionId)
        );
        toast.success(t('sessions.urlCopied', 'Session URL copied to clipboard'));
      } catch {
        toast.error(t('sessions.shareFailed', 'Unable to share link'));
      }
    },
    [runtime?.workspaceId, runtime?.workspaceSlug, sessionId, t]
  );

  const preference = async (kind: 'pin' | 'unread') => {
    if (!runtime) return;
    try {
      const entry = await runtime.repo.getDocMeta(getSessionRoomId(rootSessionId));
      if (!entry || store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
      const source = { ...(entry.meta as SessionMeta), id: rootSessionId };
      const assigned = !!accountId && source.userId === accountId;
      const view = !assigned
        ? await sessionAccess.port?.read(runtime.workspaceId, source.machineId)
        : undefined;
      const current = await runtime.repo.getDocMeta(getSessionRoomId(rootSessionId));
      if (
        !current ||
        current.meta.machineId !== source.machineId ||
        current.meta.parentSessionId !== source.parentSessionId
      )
        return;
      if (
        store.get(activeWorkspaceRuntimeAtom) !== runtime ||
        (!(!!accountId && current.meta.userId === accountId) &&
          !(
            view &&
            isSessionReadShared(source, new Map([[view.machineId, view]]), undefined, accountId)
          ))
      )
        return;
      let patch: Partial<SessionMeta>;
      if (kind === 'pin') {
        patch = { isPinned: !source.isPinned };
      } else {
        const effectiveLastMessageAt =
          typeof source.lastMessageAt === 'number' && Number.isFinite(source.lastMessageAt)
            ? source.lastMessageAt
            : 1;
        const currentUnreadAt = resolveSessionEffectiveUnreadAt(source);
        const needsUnreadWatermark =
          currentUnreadAt === null || currentUnreadAt < effectiveLastMessageAt;
        patch = {
          lastReadAt: effectiveLastMessageAt - 1,
          ...(needsUnreadWatermark ? { unreadMessageAt: effectiveLastMessageAt } : {}),
        };
      }
      await runtime.writer.upsertDocMeta(getSessionRoomId(rootSessionId), patch);
    } catch {
      toast.error(t('sessions.access.failed'));
    }
  };

  const statusViewWritable = useStatusViewWritable();
  const canPrefer = Boolean(sessionAccess.port || (!!accountId && rootMeta?.userId === accountId));
  const followsParent = useSessionFollowsParent(rootSessionId);
  const canMoveToSection = Boolean(
    rootMeta &&
    !followsParent &&
    !rootMeta.isArchived &&
    rootMeta.settledAt == null &&
    rootMeta.snoozedUntil == null &&
    statusViewWritable &&
    canPrefer &&
    typeof runtime?.repo?.openFlockDoc === 'function'
  );
  const pinSections = useOptionalWorkspacePinSections(canMoveToSection);
  const [createPinSectionTarget, setCreatePinSectionTarget] =
    useState<PinSectionNameDialogTarget | null>(null);

  const moveToSection = useCallback(
    async (sectionId: string | null, sectionsOverride?: readonly PinSection[]) => {
      if (!runtime) return;
      const entry = await runtime.repo.getDocMeta(getSessionRoomId(rootSessionId));
      if (!entry || store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
      const source = { ...(entry.meta as SessionMeta), id: rootSessionId };
      if (source.isArchived || source.settledAt != null || source.snoozedUntil != null) return;
      const assigned = !!accountId && source.userId === accountId;
      const view = !assigned
        ? await sessionAccess.port?.read(runtime.workspaceId, source.machineId)
        : undefined;
      const current = await runtime.repo.getDocMeta(getSessionRoomId(rootSessionId));
      if (
        !current ||
        current.meta.machineId !== source.machineId ||
        current.meta.parentSessionId !== source.parentSessionId
      )
        return;
      if (
        store.get(activeWorkspaceRuntimeAtom) !== runtime ||
        (!(!!accountId && current.meta.userId === accountId) &&
          !(
            view &&
            isSessionReadShared(source, new Map([[view.machineId, view]]), undefined, accountId)
          ))
      )
        return;
      const sections = sectionsOverride ?? pinSections;
      const pinnedPlacements = Object.values(store.get(sessionMetaCacheAtom))
        .filter(
          (item) => item.isArchived !== true && !item.parentSessionId && item.isPinned === true
        )
        .map((item) => ({
          id: item.id,
          pinSectionId: item.pinSectionId ?? null,
          orderKey: item.orderKey ?? null,
          recency:
            typeof item.lastMessageAt === 'number' && Number.isFinite(item.lastMessageAt)
              ? item.lastMessageAt
              : Date.parse(item.createdAt ?? '') || 0,
        }));
      const layout = buildPinnedSectionLayout(
        pinnedPlacements,
        sections,
        (placement) => placement,
        { sectionsLoaded: true }
      );
      const writes = planPinnedSessionMove(layout, {
        sessionId: rootSessionId,
        toSectionId: sectionId,
        toIndex: 0,
      });
      const targetWrite = writes.find((write) => write.sessionId === rootSessionId);
      if (!targetWrite) return;
      const key = pinSectionKey(sectionId);
      const hidden = store.get(pinSectionsHiddenAtom);
      if (hidden[key]) {
        const { [key]: _removed, ...rest } = hidden;
        store.set(pinSectionsHiddenAtom, rest);
      }
      await runtime.writer.upsertDocMeta(getSessionRoomId(rootSessionId), {
        isPinned: true,
        pinSectionId: sectionId ?? undefined,
        orderKey: targetWrite.orderKey,
      });
    },
    [accountId, pinSections, rootSessionId, runtime, sessionAccess.port, store]
  );

  const pinSectionMenu = useMemo<SidebarPinSectionMenu | undefined>(() => {
    if (!canMoveToSection || !rootMeta) return undefined;
    return {
      sections: [
        { id: null, name: t('sidebar.pinned', 'Pinned') },
        ...pinSections.map((section) => ({ id: section.id, name: section.name })),
      ],
      currentSectionId: resolveSessionPinSectionId(rootMeta, pinSections),
      onMove: (_itemId, sectionId) => {
        void moveToSection(sectionId).catch(() => toast.error(t('sessions.access.failed')));
      },
      onCreate: (itemId) => setCreatePinSectionTarget({ kind: 'create', moveItemId: itemId }),
      labels: {
        moveToSection: t('sidebar.pinSections.moveToSection', 'Move to Section'),
        newSection: t('sidebar.pinSections.newSection', 'New Section…'),
      },
    };
  }, [canMoveToSection, moveToSection, pinSections, rootMeta, t]);

  const reference = async () => {
    if (!runtime || !rootMeta) return;
    try {
      const view =
        rootMeta.userId === accountId
          ? undefined
          : await sessionAccess.store?.read(rootMeta.machineId);
      const current = await runtime.repo.getDocMeta(getSessionRoomId(rootSessionId));
      if (
        !current ||
        current.meta.machineId !== rootMeta.machineId ||
        current.meta.parentSessionId !== rootMeta.parentSessionId
      )
        return;
      if (
        store.get(activeWorkspaceRuntimeAtom) !== runtime ||
        (!(!!accountId && current.meta.userId === accountId) &&
          !(
            view &&
            isSessionReadShared(
              { ...rootMeta, id: rootSessionId },
              new Map([[view.machineId, view]]),
              undefined,
              accountId
            )
          ))
      )
        return;
      const draftAccountId = store.get(userAtom)?.id ?? runtime.accountId ?? null;
      const draftAtom = chatLandingSessionStateAtomFamily(
        buildChatLandingDraftKey(draftAccountId, runtime.workspaceSlug)
      );
      const draft = store.get(draftAtom);
      const prefix = draft.prompt && !/\s$/.test(draft.prompt) ? ' ' : '';
      const mention = `@${buildSessionMentionSlug(rootMeta.title, rootSessionId)}`;
      const start = draft.prompt.length + prefix.length;
      store.set(draftAtom, {
        ...draft,
        prompt: draft.prompt + prefix + mention + ' ',
        mentionRanges: [
          ...(draft.mentionRanges ?? []),
          { start, end: start + mention.length, value: rootSessionId, kind: 'session' },
        ],
      });
      await router.navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: runtime.workspaceSlug },
      });
    } catch {
      toast.error(t('sessions.access.failed'));
    }
  };

  const sharing: SessionSharingState = rootMeta
    ? sharingResolver.resolve(rootMeta)
    : {
        visibility: 'unknown',
        access: 'read',
        canManage: false,
        machineId: null,
        localProjectId: null,
        machineName: null,
        projectName: null,
      };

  const leftSidebarExpandButton =
    !onMobileBack && isLeftSidebarHidden ? (
      <SidebarHistoryControls onToggleSidebar={() => showNavigationSidebar()} />
    ) : undefined;
  const canDeleteSession = useCanPermanentlyDeleteSession();
  const { deleteArchivedSession } = useSessionActions();
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const canAdminDeleteArchived = Boolean(
    rootMeta?.isArchived && canDeleteSession(rootMeta, null, { hasMachineAccess: false })
  );
  const handleConfirmDeleteArchived = useCallback(async () => {
    if (!rootMeta) return;
    setDeleteConfirmOpen(false);
    try {
      await deleteArchivedSession(rootMeta.id);
    } catch (error) {
      console.error('Failed to permanently delete session', error);
      toast.error(isSessionDeleteDeniedError(error) ? error.message : t('archive.deleteFailed'));
      return;
    }
    if (onMobileBack) {
      onMobileBack();
    } else if (runtime?.workspaceSlug) {
      void router.navigate({
        to: '/$workspaceName/archive',
        params: { workspaceName: runtime.workspaceSlug },
      });
    }
  }, [deleteArchivedSession, onMobileBack, rootMeta, router, runtime?.workspaceSlug, t]);

  return (
    <>
      <SessionHistoryView
        sessionId={sessionId}
        workspaceId={runtime?.workspaceId}
        showSenderIdentity={isMultiMember}
        sharing={sharing}
        pinned={rootMeta?.isPinned ?? false}
        machineName={sharing.machineName ?? undefined}
        machineOnlineStatus={onlineStatus}
        onReference={() => {
          void reference();
        }}
        onTogglePin={
          !followsParent && (sessionAccess.port || (!!accountId && rootMeta?.userId === accountId))
            ? () => {
                void preference('pin');
              }
            : undefined
        }
        pinSectionMenu={pinSectionMenu}
        pinSectionTargetId={rootSessionId}
        onMarkUnread={
          sessionAccess.port || (!!accountId && rootMeta?.userId === accountId)
            ? () => {
                void preference('unread');
              }
            : undefined
        }
        onDelete={canAdminDeleteArchived ? () => setDeleteConfirmOpen(true) : undefined}
        title={meta?.title || t('sessions.untitled')}
        parentSession={rootMeta}
        activeSession={meta}
        childSessions={tabChildSessions}
        closedConversations={closedConversations}
        history={ownedHistory}
        awaitingUser={awaitingUser}
        historySync={ownedHistory ? historySync : undefined}
        ready={historyReady}
        onCopy={exportAllowed && historyReady && ownedHistory?.turnCount ? copy : undefined}
        onCopyUrl={
          runtime?.workspaceId && runtime.workspaceSlug
            ? () => {
                void copyLink('https');
              }
            : undefined
        }
        onCopyDeepLink={
          runtime?.workspaceId && runtime.workspaceSlug
            ? () => {
                void copyLink('deeplink');
              }
            : undefined
        }
        requiresMachine={machineUnavailable || (!!loadError && !canReadThroughStreams)}
        historyOpenFailed={!!loadError && !!canReadThroughStreams}
        onBack={onMobileBack}
        leftSlot={leftSidebarExpandButton}
        nativeApp={nativeApp}
        reserveMacTrafficLightInset={
          !nativeApp && isLeftSidebarHidden && isMacOSElectronRenderer() && !fullscreen
        }
        onSelect={(id) => {
          if (runtime)
            void router.navigate({
              to: '/$workspaceName/sessions/$sessionId',
              params: { workspaceName: runtime.workspaceSlug, sessionId: rootSessionId },
              search: { tab: formatExplicitSessionTabSearch(id) },
            });
        }}
      />
      {canMoveToSection ? (
        <PinSectionNameDialog
          target={createPinSectionTarget}
          onClose={() => setCreatePinSectionTarget(null)}
          onSubmit={async (name) => {
            if (!runtime) return;
            const section = normalizePinSection({
              id: crypto.randomUUID(),
              name,
              orderKey: planNewPinSectionOrderKey(pinSections),
            });
            if (!section) return;
            await writeWorkspacePinSection(runtime, section);
            await moveToSection(section.id, [...pinSections, section]);
          }}
        />
      ) : null}
      {canAdminDeleteArchived ? (
        <Dialog.Root open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>{t('archive.deleteConfirm.title', 'Delete permanently?')}</Dialog.Title>
              <Dialog.Description>
                {rootMeta?.repoFullName
                  ? t(
                      'archive.deleteConfirm.description.codeSession',
                      'This conversation will disappear from all devices and cannot be restored, and the worktree directory on the computer it ran on will be removed. Images in it are not removed.'
                    )
                  : t(
                      'archive.deleteConfirm.description.chatSession',
                      'This conversation will disappear from all devices and cannot be restored. Images in it are not removed.'
                    )}
              </Dialog.Description>
            </Dialog.Header>
            <Dialog.Footer>
              <Button variant="secondary" onClick={() => setDeleteConfirmOpen(false)}>
                {t('common.cancel', 'Cancel')}
              </Button>
              <Button
                variant="destructive"
                onClick={() => {
                  void handleConfirmDeleteArchived();
                }}
              >
                {t('archive.delete', 'Delete permanently')}
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Root>
      ) : null}
    </>
  );
}
