import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Provider } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import * as stylex from '@stylexjs/stylex';
import type {
  AgentBrandId,
  AgentConfigCliType,
  MessageContent,
  SessionId,
  SessionMeta,
} from '@lody/shared';
import { MessageRowView, SessionChatStreamView } from '@/components/ai-gui/view';
import { LoroSidebar } from '@/components/loro-sidebar';
import { DesktopSessionDetailLayout } from '@/components/sessions/desktop-session-detail-layout';
import { PermissionPrompt } from '@/components/sessions/floating-permission-request';
import {
  SessionConversationPage,
  SessionConversationPageBody,
} from '@/components/sessions/session-conversation-page';
import { SessionChangesSidebar } from '@/components/sessions/session-changes-sidebar';
import { SessionChatInputArea } from '@/components/sessions/session-chat-input-area';
import type { SessionChatInputAreaHandle } from '@/components/sessions/session-chat-input-area';
import { SessionInfoBar } from '@/components/sessions/session-info-bar';
import {
  SessionSidePanelTabBar,
  type SessionSidePanelOption,
  type SessionSidePanelTabItem,
} from '@/components/sessions/session-side-panel-tab-bar';
import { SessionTabBar } from '@/components/sessions/session-tab-bar';
import { SidebarSectionHeader } from '@/components/sidebar-row-shared';
import type { SessionListRepoState, SessionListRow } from '@/components/session-list';
import { PrTabView } from '@/components/sessions/pr-tab-view';
/* xterm stays out of the boot chunk even though the onboarding graph is
   statically imported: the dock only ever mounts after `terminalEverOpened`,
   so React.lazy fetches the chunk on exactly the same render that would have
   mounted a static import — the still-0-height pre-mount is unchanged. */
const TerminalDock = lazy(() =>
  import('@/components/terminal/terminal-dock').then((module) => ({
    default: module.TerminalDock,
  }))
);
import { buildAcpSelectorOptions } from '@/components/shared/acp-selector-options';
import { localizeAcpSelectorOptions } from '@/lib/acp-selector-i18n';
import { StableSessionContext } from '@/hooks/useStableSession';
import { cn } from '@lody/views/lib/cn';
import {
  DEFAULT_TOUR_IDENTITY,
  TOUR_ANNOTATION_ANCHOR,
  TOUR_CHANGES,
  TOUR_PR_CHECKS,
  TOUR_PR_DETAILS,
  TOUR_PR_MERGED,
  TOUR_PR_NUMBER,
  TOUR_PR_REPO,
  TOUR_PULL_REQUEST,
  TOUR_SESSION_ID,
  TOUR_TASKS,
  buildPermissionItem,
  buildTourHistory,
  buildTourSession,
  buildTourStableSession,
  createTourStore,
  createTourTerminalChannel,
  type TourIdentity,
} from './tour-fixtures';
import { TourBrowserPreview } from './tour-browser-preview';
import { TourCloudBoundary } from './tour-cloud-boundary';
import { tourSurface } from './surface';

// The app the tour is a tour OF.
//
// Not a drawing of it, not a "preview", not a fixed-size still life scaled into
// a card. This is `LoroSidebar` beside `DesktopSessionDetailLayout`, holding
// `SessionTabBar`, `SessionChatStreamView`, `PermissionPrompt`,
// `SessionInfoBar`, `SessionChatInputArea`, `SessionSidePanelTabBar`,
// `SessionChangesSidebar` and `TerminalDock` — every one of them the component
// production mounts, in the position production mounts it.
//
// THREE THINGS THE OLD PREVIEW GOT WRONG, all of them the same mistake — it
// hand-composed a plausible screen instead of using the real one, so it slowly
// stopped matching the product:
//
//   changes  It drew a fixed 280px right rail. The real thing is a RESIZABLE
//            panel that opens when a viewer is opened, with a tab bar carrying
//            Files / All Changes / PR / Browser and the file tabs beside them.
//   the PR   It pinned a `PullRequestBadge` above the composer. The product
//            deleted that badge; branch, ±diff, PR, CI and merge all live in
//            `SessionInfoBar`'s context stage.
//   the run  Its composer footer was the dead text "Claude Code · This machine".
//            The real footer is two working controls — `DesktopRunConfigMenu`
//            and the permission-mode button — and the machine name moved to the
//            header menu entirely.
//
// Every one of those was invisible from inside the tour and obvious the moment
// a user reached the product. Mounting the real components is the only fix that
// stays fixed.

/** The panels this session has, in production's order. */
const tourSidePanelOptions = (t: TFunction): SessionSidePanelOption[] => [
  { id: 'files', label: t('sessions.detailTabs.files', 'Files'), kind: 'files' },
  { id: 'changes', label: t('sessions.detailTabs.allChanges', 'All Changes'), kind: 'changes' },
  { id: 'browser', label: t('sessions.detailTabs.browser', 'Browser'), kind: 'browser' },
  { id: 'pr', label: t('sessions.detailTabs.pullRequest', 'Pull Request'), kind: 'pr' },
];

export type TourAppTracks = {
  reveal: number;
  tasks: number;
  archived: number;
  childTabs: number;
  subagents: number;
  /** 0 closed → 1 open. Drives the REAL resizable side panel. */
  panel: number;
  changes: number;
  terminal: number;
  annotation: number;
  pr: number;
  /** 0 → empty composer, 1 → the whole prompt typed. */
  typing: number;
};

export type TourConfigurationState = {
  step:
    | 'login'
    | 'workspace'
    | 'providers'
    | 'projects'
    | 'firstTask'
    | 'summary'
    | 'appearance'
    | 'invite';
  workspaceStatus: 'missing' | 'draft' | 'ready';
  agentStatus: 'missing' | 'preparing' | 'awaiting-auth' | 'verifying' | 'failed' | 'ready';
  projectStatus: 'missing' | 'importing' | 'ready';
  promptValue: string;
  conversationStatus: 'empty' | 'draft' | 'starting' | 'running';
  /** Agent faces available during provider configuration. The real composer
   * cycles these in its run-config trigger while keeping the menu functional. */
  runConfigAgents?: Array<{
    cliType: AgentConfigCliType;
    agentType: string;
    brandId?: AgentBrandId;
    env?: Record<string, string>;
  }>;
};

export type TourAppProps = {
  identity?: TourIdentity;
  tracks: TourAppTracks;
  /** Real product state projected from the active onboarding form. */
  configurationState?: TourConfigurationState;
  /** null while the permission is up. Set by a real press on the real card. */
  permissionAnswer: string | null;
  onPermissionAnswer: (optionId: string) => void;
  /** Which side-panel tab the film has selected, by real click. */
  activeSidePanelTab: string;
  onSidePanelTabSelect: (tabId: string) => void;
  /** Which sidebar row is selected. Changing it changes the conversation. */
  selectedTaskId: string;
  /** Which of the session's own tabs is active. */
  activeTabIndex: number;
  onSelectTabIndex: (index: number) => void;
  /** Pressed on the real merge control in the PR tab. */
  onMergePr?: () => void;
  className?: string;
};

/** The pending request the run stops on, as the product's prompt receives it. */
const TOUR_PERMISSION_TOOL_CALL = buildPermissionItem(null) as Extract<
  MessageContent,
  { type: 'tool_call' }
>;

const TOUR_PROMPT = 'Have a look at the auth module and clean it up.';
/** What the film types into the composer to start the second task. */
const TOUR_SECOND_PROMPT = 'Add tests for the token expiry path.';

/** The comment the film leaves on the preview, as one value so staging and
 *  un-staging it on a rewind cannot drift apart. */
const TOUR_ANNOTATION_REFERENCE = {
  source: 'visual_annotation',
  commentId: 'onboarding-tour-comment',
  body: 'This empty state should say what to do next.',
  status: 'completed',
  anchor: TOUR_ANNOTATION_ANCHOR,
} as const;

export function TourApp({
  identity = DEFAULT_TOUR_IDENTITY,
  tracks,
  configurationState,
  permissionAnswer,
  onPermissionAnswer,
  activeSidePanelTab,
  onSidePanelTabSelect,
  selectedTaskId,
  activeTabIndex,
  onSelectTabIndex,
  onMergePr,
  className,
}: TourAppProps): React.JSX.Element {
  const store = useMemo(() => createTourStore(identity), [identity]);
  const stableSession = useMemo(() => buildTourStableSession(identity), [identity]);
  const session = useMemo(() => buildTourSession(identity), [identity]);

  return (
    <TourCloudBoundary identity={identity}>
      <Provider store={store}>
        <StableSessionContext.Provider value={stableSession as never}>
          <TourWindow
            identity={identity}
            session={session}
            tracks={tracks}
            configurationState={configurationState}
            permissionAnswer={permissionAnswer}
            onPermissionAnswer={onPermissionAnswer}
            activeSidePanelTab={activeSidePanelTab}
            onSidePanelTabSelect={onSidePanelTabSelect}
            selectedTaskId={selectedTaskId}
            activeTabIndex={activeTabIndex}
            onSelectTabIndex={onSelectTabIndex}
            onMergePr={onMergePr}
            className={className}
          />
        </StableSessionContext.Provider>
      </Provider>
    </TourCloudBoundary>
  );
}

function TourWindow({
  identity,
  session,
  tracks,
  configurationState,
  permissionAnswer,
  onPermissionAnswer,
  activeSidePanelTab,
  onSidePanelTabSelect,
  selectedTaskId,
  activeTabIndex,
  onSelectTabIndex,
  onMergePr,
  className,
}: {
  identity: TourIdentity;
  session: SessionMeta;
  tracks: TourAppTracks;
  configurationState?: TourConfigurationState;
  permissionAnswer: string | null;
  onPermissionAnswer: (optionId: string) => void;
  activeSidePanelTab: string;
  onSidePanelTabSelect: (tabId: string) => void;
  selectedTaskId: string;
  activeTabIndex: number;
  onSelectTabIndex: (index: number) => void;
  onMergePr?: () => void;
  className?: string;
}): React.JSX.Element {
  const { t } = useTranslation();
  const composerRef = useRef<SessionChatInputAreaHandle>(null);
  const terminalChannel = useMemo(() => createTourTerminalChannel(), []);
  const annotationReference = useMemo(
    () => ({
      ...TOUR_ANNOTATION_REFERENCE,
      body: t('onboarding.tour.annotationComment', TOUR_ANNOTATION_REFERENCE.body),
    }),
    [t]
  );
  useEffect(() => () => terminalChannel.dispose(), [terminalChannel]);
  // 3 is merged. The scripted cursor presses the real merge control a beat
  // before the track gets here, so the press leads its own result.
  const merged = tracks.pr >= 3;

  const visibleTasks = useMemo(() => {
    const archived = Math.floor(tracks.archived);
    const visible = Math.max(archived, Math.min(TOUR_TASKS.length, Math.floor(tracks.tasks)));
    return TOUR_TASKS.slice(archived, visible).map((task, index) => ({
      ...task,
      // Rows keep whatever project they belong to; only the ones with no repo of
      // their own fall back to the connected project. Overwriting every row with
      // one name is what made the sidebar look single-project.
      repoFullName: task.repoFullName ?? identity.projectName,
      // Once the pull request is out the leading row is not busy any more, and
      // the row is where the product would say so.
      isWorking: index === 0 && tracks.pr >= 1 ? false : task.isWorking,
      ...(index === 0 && tracks.pr >= 1
        ? {
            prUrl: TOUR_PULL_REQUEST.url,
            prNumber: 128,
            prStatus: (merged ? 'merged' : 'open') as 'merged' | 'open',
          }
        : {}),
    }));
  }, [identity.projectName, merged, tracks.archived, tracks.pr, tracks.tasks]);

  // Once onboarding has sent the person's own first task, the run on screen is
  // theirs: their words open the conversation and name the tab, and the
  // composer they typed into is empty again. The sidebar lists it as the
  // project's first session.
  const sentPrompt =
    configurationState?.conversationStatus === 'starting'
      ? configurationState.promptValue.trim() || null
      : null;

  /**
   * The rows the sidebar's real `SessionList` renders, grouped the production
   * way: repository worktrees under their repo, never the legacy tray.
   *
   * Derived from the visible rows, so the second project APPEARS with the tasks
   * that belong to it rather than sitting there empty from the first frame.
   */
  const sidebarRows = useMemo(() => {
    const rows: SessionListRow[] = [
      ...(sentPrompt
        ? [
            {
              sessionId: TOUR_SESSION_ID,
              title: sentPrompt,
              branchName: session.branchName ?? 'main',
              machineName: t('workspace.machines.thisDevice', 'This machine'),
              repoFullName: identity.projectName,
              latestMessageAt: session.lastMessageAt ?? 0,
              addedLines: 0,
              deletedLines: 0,
              isWorking: true,
              hasUnreadMessages: false,
              isOffline: false,
              isWaitingPermission: false,
              isWorktree: true,
            } satisfies SessionListRow,
          ]
        : []),
      ...visibleTasks.map((task) => ({
        sessionId: task.taskId,
        title: task.title,
        branchName: task.branchName,
        machineId: task.machineId,
        machineName: task.machineName,
        repoFullName: task.repoFullName,
        prUrl: task.prUrl,
        prNumber: task.prNumber,
        prStatus: task.prStatus,
        prCiState: task.prCiState,
        prReadiness: task.prReadiness,
        latestMessageAt: task.latestMessageAt,
        addedLines: task.addedLines,
        deletedLines: task.deletedLines,
        isWorking: task.isWorking,
        hasUnreadMessages: task.hasUnreadMessages,
        isOffline: task.isOffline,
        isWaitingPermission: task.isWaitingPermission,
        isPinned: task.isPinned,
        isWorktree: task.isWorktree,
      })),
    ];
    return rows;
  }, [
    identity.projectName,
    sentPrompt,
    session.branchName,
    session.lastMessageAt,
    t,
    visibleTasks,
  ]);

  const sidebarRepos = useMemo<SessionListRepoState[]>(() => {
    const names = new Set<string>([identity.projectName]);
    for (const row of sidebarRows) if (row.repoFullName) names.add(row.repoFullName);
    return [...names].map((repoFullName) => ({ repoFullName, collapsed: false }));
  }, [identity.projectName, sidebarRows]);

  const history = useMemo(
    () =>
      buildTourHistory({
        prompt: sentPrompt ?? TOUR_PROMPT,
        revealed: tracks.reveal,
        permissionAnswer,
        subagents: tracks.subagents >= 0.5,
        taskId: selectedTaskId,
      }),
    [permissionAnswer, selectedTaskId, sentPrompt, tracks.reveal, tracks.subagents]
  );
  const shownSession = useMemo(
    () => (sentPrompt ? { ...session, title: sentPrompt } : session),
    [sentPrompt, session]
  );

  // A setup preview before anything has been sent shows the conversation as a
  // fresh install has it: empty. Nothing is drawn that has not happened.
  const emptyConversation =
    configurationState !== undefined && sentPrompt === null && tracks.reveal <= 0;
  const items = useMemo(
    () =>
      (emptyConversation ? [] : history).map(
        (message, turnIndex) =>
          ({ type: 'message', sessionId: TOUR_SESSION_ID, message, turnIndex }) as const
      ),
    [emptyConversation, history]
  );

  /**
   * The permission is up exactly when the run has reached it and nobody has
   * answered. It is NOT a separate flag: deriving it from the same history the
   * stream renders means the card cannot be showing while the conversation
   * says it was already answered.
   */
  const permissionPending = permissionAnswer === null && Math.floor(tracks.reveal) >= 5;

  // The visual-annotation chip is staged through the composer's OWN handle —
  // the same call the Browser panel makes when you comment on a running page.
  // Nothing here draws a chip; the composer produces its own.
  /**
   * The composer types itself.
   *
   * `SessionChatInputAreaHandle.setInputText` is the product's own handle, so
   * this is genuinely text arriving in the real composer — which is what the
   * "asking for something makes a task" beat needed and did not have. Before,
   * that beat pointed the camera at the sidebar and a row simply appeared, with
   * nothing on screen to say where it came from.
   */
  const typedRef = useRef<string>('');
  useEffect(() => {
    const target = sentPrompt
      ? ''
      : (configurationState?.promptValue ?? (tracks.typing > 0 ? TOUR_SECOND_PROMPT : ''));
    const shown = configurationState
      ? target
      : target.slice(0, Math.round(target.length * Math.min(1, tracks.typing)));
    if (shown === typedRef.current) return;
    typedRef.current = shown;
    composerRef.current?.setInputText(shown);
  }, [configurationState, sentPrompt, tracks.typing]);

  const stagedAnnotation = useRef(false);
  useEffect(() => {
    // Rewound past the comment: take the chip back out, so scrubbing to the
    // start shows the composer as it was rather than carrying a reference to
    // something that has not been said yet.
    if (tracks.annotation <= 0.05 && stagedAnnotation.current) {
      stagedAnnotation.current = false;
      composerRef.current?.toggleVisualAnnotationReference(annotationReference);
      return undefined;
    }
    if (tracks.annotation < 0.6 || stagedAnnotation.current) return undefined;
    stagedAnnotation.current = true;
    // Deferred a task. The composer's handle commits synchronously, and calling
    // it from inside this effect lands a `flushSync` in React's commit phase —
    // the chip still appears, but React warns and the write is not batched with
    // anything else happening on that frame.
    const staged = window.setTimeout(() => {
      composerRef.current?.addVisualAnnotationReference(annotationReference);
    }, 0);
    return () => window.clearTimeout(staged);
  }, [annotationReference, tracks.annotation]);

  const childSessions = useMemo(() => {
    const count = Math.floor(tracks.childTabs);
    return [
      {
        title: t('onboarding.tour.childMigrationTitle', 'Check the migration path'),
        id: `${session.id}-child-1`,
      },
      {
        title: t('onboarding.tour.childChangelogTitle', 'Write the changelog entry'),
        id: `${session.id}-child-2`,
      },
    ]
      .slice(0, count)
      .map(
        (child) =>
          ({
            ...session,
            id: child.id as SessionId,
            title: child.title,
            parentSessionId: session.id,
            status: { type: 'idle' as const },
          }) as SessionMeta
      );
  }, [session, t, tracks.childTabs]);

  const revealedChanges = useMemo(
    () => TOUR_CHANGES.slice(0, Math.floor(tracks.changes)),
    [tracks.changes]
  );

  const sidePanelTabs: SessionSidePanelTabItem[] = useMemo(() => {
    const tabs: SessionSidePanelTabItem[] = [
      { id: 'files', label: t('sessions.detailTabs.files', 'Files'), kind: 'files' },
      {
        id: 'changes',
        label: t('sessions.detailTabs.allChanges', 'All Changes'),
        kind: 'changes',
      },
    ];
    // The running-app tab is always OPEN in the film — the script presses it —
    // even though production only offers it once a browser session exists. Its
    // kind is the product's `'browser'`, and the tour anchor follows the kind,
    // so renaming one without the other silently unaims the camera.
    tabs.push({
      id: 'browser',
      label: t('sessions.detailTabs.browser', 'Browser'),
      kind: 'browser',
    });
    if (tracks.pr >= 1) {
      tabs.push({
        id: 'pr',
        label: t('sessions.detailTabs.pullRequest', 'Pull Request'),
        kind: 'pr',
      });
    }
    if (tracks.changes >= 3) {
      tabs.push({
        id: 'diff:src/auth/token.ts',
        label: 'token.ts',
        kind: 'diff',
        filePath: 'src/auth/token.ts',
        closeable: true,
      });
    }
    return tabs;
  }, [t, tracks.changes, tracks.pr]);

  // What the tab bar's "+" menu offers: every panel the session has that is
  // not already open. In the film the script opens them all, so this is
  // usually empty — but it is a REQUIRED prop of a production control, and
  // leaving it off is what crashed the overlay on boot after the side panels
  // became opt-in upstream.
  const availableSidePanels: SessionSidePanelOption[] = useMemo(() => {
    const open = new Set(sidePanelTabs.map((tab) => tab.id));
    return tourSidePanelOptions(t).filter((panel) => !open.has(panel.id));
  }, [sidePanelTabs, t]);

  const selectorOptions = useMemo(() => {
    const target = {
      configId: session.agentConfigId!,
      cliType: session.cliType,
      agentType: session.agentType,
    };
    return localizeAcpSelectorOptions(buildAcpSelectorOptions(target), t, target);
  }, [session.agentConfigId, session.agentType, session.cliType, t]);
  const [modeId, setModeId] = useState<string | null>(
    () => selectorOptions.modeOptions[0]?.value ?? null
  );
  const [modelId, setModelId] = useState<string | null>(
    () => selectorOptions.modelOptions[0]?.value ?? null
  );

  const panelOpen = tracks.panel >= 0.5;
  const windowProps = stylex.props(tourSurface.window);
  const configurationActivity = (() => {
    if (!configurationState) return null;
    switch (configurationState.agentStatus) {
      case 'preparing':
        return {
          label: t('onboarding.preview.agentPreparing', 'Preparing {{agent}}…', {
            agent: identity.agentName,
          }),
          tone: 'primary' as const,
        };
      case 'awaiting-auth':
        return {
          label: t('onboarding.preview.agentAuth', 'Waiting for agent sign-in'),
          tone: 'warning' as const,
        };
      case 'verifying':
        return {
          label: t('onboarding.preview.agentVerifying', 'Verifying the agent runtime…'),
          tone: 'primary' as const,
        };
      case 'failed':
        return {
          label: t('onboarding.preview.agentFailed', 'Agent setup needs attention'),
          tone: 'warning' as const,
        };
      default:
        if (configurationState.projectStatus === 'importing') {
          return {
            label: t('onboarding.preview.projectImporting', 'Adding project…'),
            tone: 'primary' as const,
          };
        }
        if (configurationState.conversationStatus === 'starting') {
          return {
            label: t('onboarding.preview.conversationStarting', 'Starting your first task…'),
            tone: 'primary' as const,
          };
        }
        return null;
    }
  })();
  // Latched: once the dock has been open it stays mounted, so re-opening it
  // later costs a height change rather than another xterm.
  const terminalEverOpened = useRef(false);
  if (tracks.terminal > 0) terminalEverOpened.current = true;

  return (
    <div
      data-tour-anchor="window"
      {...windowProps}
      className={cn(windowProps.className, className)}
    >
      {/* Window chrome. The tour is a WINDOW on a desk, not a fullscreen slab:
          nobody runs their editor fullscreen, and a frameless rectangle reads
          as a screenshot of a product rather than a product. */}
      <div data-tour-anchor="window.chrome" {...stylex.props(tourSurface.chrome)}>
        <span {...stylex.props(tourSurface.chromeDots)}>
          <span {...stylex.props(tourSurface.chromeDot, tourSurface.chromeDotRed)} />
          <span {...stylex.props(tourSurface.chromeDot, tourSurface.chromeDotYellow)} />
          <span {...stylex.props(tourSurface.chromeDot, tourSurface.chromeDotGreen)} />
        </span>
        {/* <span>
          {identity.projectName}
        </span> */}
        <span {...stylex.props(tourSurface.chromeSpacer)} />
      </div>

      <div {...stylex.props(tourSurface.body)}>
        <div data-tour-anchor="sidebar" {...stylex.props(tourSurface.sidebarColumn)}>
          <LoroSidebar
            {...stylex.props(tourSurface.sidebar)}
            defaultWidth={280}
            minWidth={280}
            maxWidth={280}
            workspaceName={identity.workspaceName}
            userEmail={identity.userEmail}
            currentWorkspaceId={'onboarding-tour-workspace' as never}
            workspaces={
              [{ id: 'onboarding-tour-workspace', name: identity.workspaceName }] as never
            }
            activeNav="home"
            organizeMode="workspace"
            sessionListProps={{
              sessions: sidebarRows,
              repos: sidebarRepos,
              selectedSessionId: sentPrompt ? TOUR_SESSION_ID : selectedTaskId,
              sectionHeader: (
                <SidebarSectionHeader label={t('sidebar.repositories', 'Repositories')} />
              ),
            }}
          />
        </div>

        <div {...stylex.props(tourSurface.conversation)}>
          <DesktopSessionDetailLayout
            // Its OWN key. The film is a fixed composition in a window of a
            // fixed size; inheriting the user's saved split makes it open at
            // an arbitrary one, and the camera — which frames real nodes —
            // faithfully follows the arbitrary layout.
            defaultSizes={{ main: 68, sidebar: 32 }}
            sidebarOpen={panelOpen}
            onSidebarCollapse={() => undefined}
            deleteConfirmDialog={null}
            topBar={
              <div data-tour-anchor="tab-bar">
                <SessionTabBar
                  variant="session"
                  parentSession={shownSession}
                  childSessions={childSessions}
                  draftTabs={[]}
                  archivedChildSessions={[]}
                  activeTabSessionId={
                    activeTabIndex === 0
                      ? session.id
                      : (childSessions[activeTabIndex - 1]?.id ?? session.id)
                  }
                  onTabSelect={(id) => {
                    const index = childSessions.findIndex((child) => child.id === id);
                    onSelectTabIndex(index < 0 ? 0 : index + 1);
                  }}
                  onNewTab={() => undefined}
                  onTabRename={() => undefined}
                  onTabClose={() => undefined}
                  tabOrder={childSessions.map((child) => child.id)}
                />
              </div>
            }
            chatSurfaces={
              <SessionConversationPage
                className={stylex.props(tourSurface.fullHeight).className}
                bodySlot={
                  <SessionConversationPageBody
                    streamSlot={
                      <div data-tour-anchor="stream" {...stylex.props(tourSurface.fullHeight)}>
                        <SessionChatStreamView
                          sessionId={TOUR_SESSION_ID}
                          items={items}
                          // A fresh window says nothing about its emptiness; the
                          // product's own "no messages" line would be noise here.
                          emptyState={emptyConversation ? <span /> : undefined}
                          renderMessageRow={({ message, sessionId }) => (
                            <MessageRowView message={message} sessionId={sessionId} />
                          )}
                          className={stylex.props(tourSurface.fullHeight).className}
                          agentActivityLabel={
                            emptyConversation
                              ? (configurationActivity?.label ?? null)
                              : (configurationActivity?.label ??
                                (permissionPending
                                  ? t('sessions.statusIndicator.requestPermission')
                                  : Math.floor(tracks.reveal) >= 13
                                    ? null
                                    : t('sessions.statusIndicator.running')))
                          }
                          agentActivityTone={
                            configurationActivity?.tone ??
                            (permissionPending ? 'warning' : 'primary')
                          }
                        />
                      </div>
                    }
                    permissionSlot={
                      permissionPending ? (
                        // The product's own card, in the product's own slot. The
                        // scripted cursor presses the real button inside it; the
                        // resolution is this component resolving, not a flag.
                        <div
                          data-tour-anchor="permission"
                          {...stylex.props(tourSurface.permissionSlot)}
                        >
                          <PermissionPrompt
                            toolCall={TOUR_PERMISSION_TOOL_CALL}
                            permission={TOUR_PERMISSION_TOOL_CALL.permissionRequest!}
                            onSelect={onPermissionAnswer}
                          />
                        </div>
                      ) : null
                    }
                    composerSlot={
                      <div data-tour-anchor="composer">
                        <div data-tour-anchor="info-bar">
                          <SessionInfoBar
                            status={null}
                            projectName={identity.projectName}
                            // A setup preview has no session yet, so it has no
                            // session branch either: show the project's own.
                            branch={configurationState ? 'main' : session.branchName}
                            pr={tracks.pr >= 1 ? TOUR_PULL_REQUEST : null}
                            prCiRuns={
                              tracks.pr >= 2
                                ? [
                                    { name: 'typecheck', status: 'success' as const },
                                    { name: 'test', status: 'success' as const },
                                  ]
                                : undefined
                            }
                            diffStat={
                              revealedChanges.length > 0
                                ? {
                                    add: revealedChanges.reduce((sum, e) => sum + (e.add ?? 0), 0),
                                    del: revealedChanges.reduce((sum, e) => sum + (e.del ?? 0), 0),
                                  }
                                : null
                            }
                            contextActions={
                              tracks.pr >= 1
                                ? undefined
                                : revealedChanges.length > 0
                                  ? [
                                      {
                                        kind: 'standard',
                                        id: 'create-pr',
                                        label: t('sessions.createPr', 'Create PR'),
                                        onClick: () => undefined,
                                      } as never,
                                    ]
                                  : undefined
                            }
                            onOpenPr={() => onSidePanelTabSelect('pr')}
                            onOpenAllChanges={() => onSidePanelTabSelect('changes')}
                            syncing={
                              configurationState?.agentStatus === 'preparing' ||
                              configurationState?.agentStatus === 'verifying' ||
                              configurationState?.projectStatus === 'importing' ||
                              configurationState?.conversationStatus === 'starting'
                            }
                          />
                        </div>
                        <SessionChatInputArea
                          // The info bar above owns this gap, as on the session page.
                          hideTopSpacer
                          ref={composerRef}
                          session={session}
                          sessionLocalProjectRootPath={`/Users/you/Code/${identity.projectName}`}
                          isMachineRemoved={false}
                          isAgentBusy={configurationState?.conversationStatus === 'starting'}
                          isDark
                          isEmptyConversation={false}
                          selectedModeId={modeId}
                          selectedModelId={modelId}
                          modeOptions={selectorOptions.modeOptions}
                          modelOptions={selectorOptions.modelOptions}
                          configOptionSelectors={selectorOptions.configOptionSelectors}
                          availableCommands={[]}
                          onModeChange={setModeId}
                          onModelChange={setModelId}
                          onSendMessage={async () => false}
                          onStop={() => undefined}
                          onRemoveQueueItem={async () => undefined}
                          disableImageUpload
                        />
                      </div>
                    }
                  />
                }
              />
            }
            terminalDock={
              terminalEverOpened.current ? (
                <div
                  data-tour-anchor="terminal"
                  style={{
                    // Height, not mount/unmount. The dock carries a real xterm;
                    // building one while the camera is moving toward it is a
                    // long commit on exactly the wrong frames. It mounts once,
                    // at zero height, and thereafter only grows and shrinks.
                    height: `${Math.round(tracks.terminal * 260)}px`,
                    opacity: Math.min(1, tracks.terminal * 2),
                    overflow: 'hidden',
                    transition: 'height 420ms ease, opacity 420ms ease',
                  }}
                >
                  <Suspense fallback={null}>
                    <TerminalDock
                      channel={terminalChannel}
                      sessionId={TOUR_SESSION_ID}
                      defaultView="terminal"
                      autoOpenFirstTerminal
                    />
                  </Suspense>
                </div>
              ) : null
            }
            secondaryPanel={
              <div
                data-tour-anchor="side-panel"
                // The edge belongs to an OPEN panel. Collapsed, the panel is a
                // zero-width sliver whose border drew a notch into the window's
                // right edge.
                {...stylex.props(tourSurface.sidePanel, panelOpen && tourSurface.sidePanelOpen)}
              >
                <SessionSidePanelTabBar
                  scopeKey="tour"
                  tabs={sidePanelTabs}
                  activeTabId={activeSidePanelTab}
                  availablePanels={availableSidePanels}
                  onTabSelect={onSidePanelTabSelect}
                  onTabClose={() => undefined}
                  onPanelOpen={onSidePanelTabSelect}
                  addPanelLabel={String(t('sessions.sidebar.addPanel', 'Add panel'))}
                  closeTabLabel={(label) =>
                    String(
                      t('sessions.fileViewer.closeTab', 'Close {{fileName}}', {
                        fileName: label,
                      })
                    )
                  }
                  className={stylex.props(tourSurface.sidePanelTabs).className}
                />
                <div {...stylex.props(tourSurface.sidePanelBody)}>
                  {/*
                    ALL of these stay mounted; only visibility switches.

                    This is what the stutter was. Mounting `PrTabView` or the
                    preview page for the first time — while the camera is
                    mid-move toward the panel they live in — puts a large React
                    commit on the exact frames the move needs. Production keeps
                    its side-panel surfaces mounted for the same class of reason
                    (`session-detail.tsx` hides the Browser panel rather than
                    unmounting it, so its DOM and history survive a tab switch).
                  */}
                  <TourPanelSurface active={activeSidePanelTab === 'changes'}>
                    <SessionChangesSidebar
                      ready
                      synced
                      changeEntries={revealedChanges}
                      changeFilePaths={revealedChanges.map((entry) => entry.filePath)}
                      onOpenChangesDiff={() => onSidePanelTabSelect('diff:src/auth/token.ts')}
                    />
                  </TourPanelSurface>
                  <TourPanelSurface active={activeSidePanelTab === 'browser'}>
                    <TourBrowserPreview
                      annotation={tracks.annotation}
                      commentBody={annotationReference.body}
                    />
                  </TourPanelSurface>
                  <TourPanelSurface active={activeSidePanelTab === 'pr'}>
                    <PrTabView
                      repoFullName={TOUR_PR_REPO}
                      prNumber={TOUR_PR_NUMBER}
                      state="ready"
                      onMerge={onMergePr}
                      data={{
                        pullRequest: merged ? TOUR_PR_MERGED : TOUR_PR_DETAILS,
                        reviewThreads: [],
                        reviews: [],
                        issueComments: [],
                        checkRuns: TOUR_PR_CHECKS,
                      }}
                    />
                  </TourPanelSurface>
                  <TourPanelSurface
                    active={
                      activeSidePanelTab !== 'changes' &&
                      activeSidePanelTab !== 'browser' &&
                      activeSidePanelTab !== 'pr'
                    }
                  >
                    <TourDiffPlaceholder />
                  </TourPanelSurface>
                </div>
              </div>
            }
          />
        </div>
      </div>
    </div>
  );
}

/**
 * One side-panel surface, hidden rather than unmounted.
 *
 * `display: none` and not `visibility`, so a hidden surface costs no layout —
 * but the subtree, its state and its DOM survive, which is the whole point.
 */
function TourPanelSurface({
  active,
  children,
}: {
  active: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div
      {...stylex.props(tourSurface.fullHeight)}
      style={{ display: active ? 'block' : 'none' }}
      aria-hidden={!active}
    >
      {children}
    </div>
  );
}

/**
 * The diff surface, while the real one cannot run.
 *
 * The production viewer is Monaco reading a CLI-local evidence store over
 * Machine RPC; there is no honest way to mount it against fixtures. So this is
 * deliberately a PLAIN diff rather than a lookalike of the real viewer's
 * chrome: it shows the content the beat is about without claiming to be a
 * component it is not. Everything else on screen is the real thing, and this is
 * the one place that is stated rather than implied.
 */
function TourDiffPlaceholder(): React.JSX.Element {
  const lines: Array<[string, string]> = [
    ['ctx', 'export function createSession(user: User) {'],
    ['del', '  const token = signToken(user.id, DEFAULT_TTL)'],
    ['del', '  cache.set(token, user.id)'],
    ['add', '  const token = issueToken(user)'],
    ['ctx', '  return { user, token }'],
    ['ctx', '}'],
  ];
  return (
    <div {...stylex.props(tourSurface.diffSurface)}>
      {lines.map(([kind, text], index) => (
        <div
          key={index}
          {...stylex.props(
            tourSurface.diffLine,
            kind === 'add' && tourSurface.diffAdded,
            kind === 'del' && tourSurface.diffRemoved,
            kind === 'ctx' && tourSurface.diffContext
          )}
        >
          {kind === 'add' ? '+' : kind === 'del' ? '-' : ' '} {text}
        </div>
      ))}
    </div>
  );
}
