import * as stylex from '@stylexjs/stylex';
import { Tooltip } from '@lody/ui/tooltip';
import { SidebarOwnerFilterBar } from '@/components/sidebar-owner-filter';
import {
  SidebarMachineFilterBar,
  type SidebarFilterMachine,
} from '@/components/sidebar-machine-filter';
import { filterChipStyles } from '@/components/sidebar-filter-option-styles';
import { registerBuiltInCommands, unregisterBuiltInCommands } from '@/lib/commands';
import { __resetPlatformCacheForTests } from '@/lib/commands/platform';
import type { Meta, StoryObj } from '@storybook/react';
import { userEvent, within } from 'storybook/test';
import { TodayColumnSash, TodayPinnedCard } from '@/components/today/today-pinned-column';
import todayDayStreamMeta, {
  PinnedTodayToolbar,
  TodayWithEarlierDay,
} from './TodayDayStream.stories';

const TodayDayStreamDemo = todayDayStreamMeta.component!;
import { E2eeAddDeviceMenuItems } from '@/components/e2ee-add-device-menu-items';
import { E2eeOfflineSummaryText } from '@/components/e2ee-offline-window';
import { E2eeDeviceRequestsContext } from '@/components/pages/e2ee-device-requests';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createStore, Provider, useAtom } from 'jotai';
import { FolderPlus } from 'lucide-react';
import { Button } from '@lody/ui/button';
import type {
  LoroSidebarChatScope,
  LoroSidebarNavKey,
  LoroSidebarOrganizeMode,
  LoroSidebarProps,
} from '@/components/loro-sidebar';
import { LoroSidebar } from '@/components/loro-sidebar';
import { NAVIGATION_RAIL_WIDTH, navigationRailChromeStyles } from '@/components/navigation-rail';
import { SidebarUpdateBanner } from '@/components/sidebar-update-banner';
import { SidebarFilterMenu } from '@/components/sidebar-filter-menu';
import { WorkspaceCard, WorkspaceColumns } from '@/components/workspace-frame';
import { sidebarCollapsedAtom, sidebarLastWidthAtom } from '@/atoms/sidebar-state';
import { CollapsedSidebarShellFrame } from '@/components/sessions/collapsed-sidebar-shell-frame';
import { DesktopSessionDetailLayout } from '@/components/sessions/desktop-session-detail-layout';
import { LocalProjectItem } from '@/components/loro-app-sidebar';
import {
  SIDEBAR_STICKY_SECTION_HEADER_CLASS,
  SidebarSectionHeader,
  SidebarWokenSessionsSync,
} from '@/components/sidebar-row-shared';
import { sidebarWokenSessionIds } from '@/lib/sidebar-status-group';
import { buildSidebarOpenerRowResolver } from '@/components/sessions/session-list-rows';
import { SessionList } from '@/components/session-list';
import type { SessionListProps } from '@/components/session-list';
import type {
  SessionListRepoMove,
  SessionListRepoState,
  SessionListRow,
} from '@/components/session-list';
import {
  toStatusViewSession,
  type SidebarUpdatedBucketKey,
  type SidebarUpdatedItem,
} from '@/components/sidebar-updated-session-list';
import { buildStatusViewTiers, flattenStatusViewRows } from '@lody/shared';
import { isSidebarBucketCollapsed } from '@/lib/sidebar-status-group';
import { useIsMobile } from '@/hooks/use-mobile';
import { SessionConversationStoryHarness } from './SessionConversationPage.stories';
import type {
  LocalProjectHistoryProvider,
  LocalProjectId,
  LocalProjectMeta,
  MachineId,
  SessionId,
  SessionMeta,
  SessionStatus,
} from '@lody/shared';
const sidebarStory = stylex.create({
  section: { marginBottom: 'calc(var(--spacing) * 3)' },
  collapsed: { marginBottom: 'calc(var(--spacing) * 1)' },
  group: {
    ':is(*) > :not(:last-child)': {
      marginBlockStart: 0,
      marginBlockEnd: 'calc(var(--spacing) * .5)',
    },
  },
});
const storySpacing = stylex.create({
  children: {
    ':is(*) > :not(:last-child)': {
      marginBlockStart: 0,
      marginBlockEnd: 'calc(var(--spacing) * 1)',
    },
  },
  children1: {
    ':is(*) > :not(:last-child)': {
      marginBlockStart: 0,
      marginBlockEnd: 'calc(var(--spacing) * 0.5)',
    },
  },
  children2: {
    ':is(*) > :not(:last-child)': {
      marginBlockStart: 0,
      marginBlockEnd: 'calc(var(--spacing) * 0.5)',
    },
  },
});

const storyLayoutStylesStylesStyles = stylex.create({
  frame: {
    height: 'calc(var(--spacing) * 4)',
    width: 'calc(var(--spacing) * 4)',
  },
});

const storyLayoutStylesStyles = stylex.create({
  canvas: {
    'border-radius': 'var(--radius-2xl)',
    'border-style': 'solid',
    'border-width': '1px',
    'border-color': 'hsl(var(--border) / 1)',
    'background-color': 'hsl(var(--card) / 1)',
    padding: 'calc(var(--spacing) * 6)',
    color: 'hsl(var(--card-foreground) / 1)',
    'box-shadow': '0 0 #0000, 0 0 #0000, 0 0 #0000, 0 0 #0000, 0 1px 2px 0 rgb(0 0 0 / 0.05)',
  },
});

const storyLayoutStyles = stylex.create({
  caption: {
    'font-size': 'var(--text-lg)',
    'line-height': 'var(--text-lg--line-height)',
    'font-weight': 'var(--font-weight-semibold)',
  },
  caption2: {
    'margin-top': 'calc(var(--spacing) * 2)',
    'font-size': 'var(--text-sm)',
    'line-height': 'var(--text-sm--line-height)',
    color: 'hsl(var(--muted-foreground) / 1)',
  },
  frame: {
    height: '360px',
    width: '280px',
    'overflow-y': 'auto',
    'border-radius': 'var(--radius-xl)',
    'border-style': 'solid',
    'border-width': '1px',
    'border-color': 'color-mix(in oklab, hsl(var(--sidebar-border) / 1) 60%, transparent)',
    'background-color': 'hsl(var(--sidebar-background) / 1)',
    padding: 'calc(var(--spacing) * 2)',
  },
});

const storyLayout = stylex.create({
  frame: {
    'min-height': '100vh',
    width: '100%',
    'background-color': 'hsl(var(--background) / 1)',
    color: 'hsl(var(--foreground) / 1)',
  },
  frame2: {
    height: '100vh',
    width: '100%',
  },
  canvas: {
    padding: 'calc(var(--spacing) * 6)',
  },
  row: {
    display: 'flex',
    height: '100dvh',
    width: '100%',
    overflow: 'hidden',
    'background-color': 'hsl(var(--sidebar-background) / 1)',
    color: 'hsl(var(--foreground) / 1)',
  },
  element: {
    'min-width': 'calc(var(--spacing) * 0)',
    flex: '1',
    overflow: 'hidden',
  },
  row2: {
    display: 'flex',
    'align-items': 'center',
    gap: 'calc(var(--spacing) * 1)',
  },
  frame3: {
    'min-height': '100vh',
    width: '100%',
    'background-color': 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 10)',
    color: 'hsl(var(--foreground) / 1)',
  },
  row3: {
    display: 'flex',
    height: 'calc(100vh - 5rem)',
    'align-items': 'flex-start',
    gap: 'calc(var(--spacing) * 8)',
  },
  section: {
    flex: '1',
  },
  row4: {
    display: 'flex',
    'min-height': '100vh',
    width: '100%',
    'align-items': 'flex-start',
    'justify-content': 'center',
    'background-color': 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 10)',
  },
});

const NOW = Date.now();
const EMPTY_LIVE_SESSION_STATUSES = new Map<string, SessionStatus>();

const codexHistoryProvider = {
  cliType: 'builtin',
  agentType: 'codex',
} satisfies LocalProjectHistoryProvider;

const claudeHistoryProvider = {
  cliType: 'builtin',
  agentType: 'claude',
} satisfies LocalProjectHistoryProvider;

const demoTaskListProps: SessionListProps = {
  selectedSessionId: 'task-4',
  repos: [
    { repoFullName: 'loro-dev/loro', collapsed: false },
    { repoFullName: 'loro-dev/lody', collapsed: false },
  ],
  sessions: [
    {
      sessionId: 'task-1',
      title: 'Open PR · CI passed',
      repoFullName: 'loro-dev/loro',
      branchName: 'feat/browser-notifications',
      prUrl: 'https://github.com/loro-dev/loro/pull/123',
      prStatus: 'open',
      prCiState: 's',
      latestMessageAt: NOW - 24 * 60 * 60 * 1000,
      addedLines: 123,
      deletedLines: 912,
      isWorking: true,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
      isPinned: true,
    },
    {
      sessionId: 'task-open-failed',
      title: 'Open PR · CI failed',
      repoFullName: 'loro-dev/loro',
      branchName: 'fix/open-failed',
      prUrl: 'https://github.com/loro-dev/loro/pull/124',
      prStatus: 'open',
      prCiState: 'f',
      latestMessageAt: NOW - 25 * 60 * 60 * 1000,
      addedLines: 64,
      deletedLines: 8,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-2',
      title: 'Merged PR · CI passed',
      repoFullName: 'loro-dev/loro',
      branchName: 'feat/meta-persistence',
      prUrl: 'https://github.com/loro-dev/loro/pull/456',
      prStatus: 'merged',
      prCiState: 's',
      latestMessageAt: NOW - 2 * 24 * 60 * 60 * 1000,
      addedLines: 456,
      deletedLines: 12,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-merged-failed',
      title: 'Merged PR · CI failed',
      repoFullName: 'loro-dev/loro',
      branchName: 'fix/merged-failed',
      prUrl: 'https://github.com/loro-dev/loro/pull/457',
      prStatus: 'merged',
      prCiState: 'f',
      latestMessageAt: NOW - 3 * 24 * 60 * 60 * 1000,
      addedLines: 21,
      deletedLines: 5,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-3',
      title: 'Why frontend crash',
      repoFullName: 'loro-dev/loro',
      branchName: 'fix/frontend-crash',
      prUrl: 'https://github.com/loro-dev/loro/pull/789',
      prStatus: 'closed',
      latestMessageAt: NOW - 7 * 24 * 60 * 60 * 1000,
      addedLines: 0,
      deletedLines: 0,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: true,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-4',
      title: 'Draft PR · CI passed',
      repoFullName: 'loro-dev/lody',
      branchName: 'fix/data-persistence',
      prUrl: 'https://github.com/loro-dev/lody/pull/78',
      prStatus: 'draft',
      prCiState: 's',
      latestMessageAt: NOW - 10 * 60 * 1000,
      addedLines: 456,
      deletedLines: 12,
      isWorking: false,
      hasUnreadMessages: true,
      isOffline: false,
      isWaitingPermission: false,
      isPinned: true,
    },
    {
      sessionId: 'task-draft-failed',
      title: 'Draft PR · CI failed',
      repoFullName: 'loro-dev/lody',
      branchName: 'fix/draft-failed',
      prUrl: 'https://github.com/loro-dev/lody/pull/79',
      prStatus: 'draft',
      prCiState: 'f',
      latestMessageAt: NOW - 11 * 60 * 1000,
      addedLines: 84,
      deletedLines: 7,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-draft-running',
      title: 'Draft PR · CI running',
      repoFullName: 'loro-dev/lody',
      branchName: 'fix/draft-running',
      prUrl: 'https://github.com/loro-dev/lody/pull/80',
      prStatus: 'draft',
      prCiState: 'p',
      latestMessageAt: NOW - 12 * 60 * 1000,
      addedLines: 32,
      deletedLines: 4,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-draft-expected',
      title: 'Draft PR · CI expected',
      repoFullName: 'loro-dev/lody',
      branchName: 'fix/draft-expected',
      prUrl: 'https://github.com/loro-dev/lody/pull/81',
      prStatus: 'draft',
      prCiState: 'x',
      latestMessageAt: NOW - 13 * 60 * 1000,
      addedLines: 18,
      deletedLines: 2,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-5',
      title: 'Delete outdated comments',
      repoFullName: 'loro-dev/lody',
      branchName: 'chore/delete-comments',
      latestMessageAt: NOW - 14 * 60 * 1000,
      addedLines: 0,
      deletedLines: 172,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-6',
      title: 'Temperature of the sun',
      repoFullName: null,
      branchName: '',
      latestMessageAt: NOW - 60 * 60 * 1000,
      addedLines: 0,
      deletedLines: 0,
      isWorking: false,
      hasUnreadMessages: true,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-7',
      title: 'How to design workflow',
      repoFullName: '',
      branchName: '',
      latestMessageAt: NOW - 2 * 60 * 60 * 1000,
      addedLines: 0,
      deletedLines: 0,
      isWorking: false,
      hasUnreadMessages: true,
      isOffline: false,
      isWaitingPermission: false,
    },
  ],
};

const externalHistoryTaskListProps: SessionListProps = {
  ...demoTaskListProps,
  selectedSessionId: 'task-6',
  sessions: demoTaskListProps.sessions.map((task) => {
    if (task.sessionId === 'task-6') {
      return {
        ...task,
        title: 'Codex imported ACP conversation',
        latestMessageAt: NOW - 35 * 60 * 1000,
        externalHistoryProvider: codexHistoryProvider,
      };
    }
    if (task.sessionId === 'task-7') {
      return {
        ...task,
        title: 'Claude imported ACP conversation',
        latestMessageAt: NOW - 2 * 60 * 60 * 1000,
        externalHistoryProvider: claudeHistoryProvider,
      };
    }
    return task;
  }),
};

const meta = {
  title: 'Components/LodySidebar',
  component: LoroSidebar,
  parameters: {
    layout: 'fullscreen',
  },
  tags: ['autodocs'],
  excludeStories: ['WorkspaceSidebarHarness'],
} satisfies Meta<typeof LoroSidebar>;

export default meta;
type Story = StoryObj<typeof meta>;

type StoryLayoutProps = Parameters<typeof LoroSidebar>[0] & {
  storyContent?: ReactNode;
  storyStatus?: Record<string, Pick<SidebarUpdatedItem, 'settledAt' | 'snoozedUntil'>>;
  initialUpdatedBucketsCollapsed?: Partial<Record<SidebarUpdatedBucketKey, boolean>>;
  /** Between the sidebar and the page card, as the shell places pinned Today. */
  besideSidebar?: ReactNode;
  fullApp?: boolean;
};

function StoryLayout({
  storyContent,
  storyStatus,
  initialUpdatedBucketsCollapsed,
  besideSidebar,
  fullApp = false,
  ...args
}: StoryLayoutProps) {
  const [activeNav, setActiveNav] = useState<LoroSidebarNavKey>(args.activeNav ?? 'home');
  const [workspaceId, setWorkspaceId] = useState(args.currentWorkspaceId);
  const baseSessionListProps = args.sessionListProps ?? demoTaskListProps;
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    baseSessionListProps.selectedSessionId ?? null
  );
  const [repos, setRepos] = useState<SessionListRepoState[]>(baseSessionListProps.repos);
  const [chatsCollapsed, setChatsCollapsed] = useState(false);
  const [pinnedSectionCollapsed, setPinnedSectionCollapsed] = useState(false);
  const [sessions, setTasks] = useState<SessionListRow[]>(baseSessionListProps.sessions);
  const [statusById, setStatusById] = useState<
    Record<string, Pick<SidebarUpdatedItem, 'settledAt' | 'snoozedUntil'>>
  >(() => storyStatus ?? {});
  const [organizeMode, setOrganizeMode] = useState<LoroSidebarOrganizeMode>(
    args.organizeMode ?? 'workspace'
  );
  const [chatScope, setChatScope] = useState<LoroSidebarChatScope>(args.chatScope ?? 'my');
  const [showUpdatedProjectNames, setShowUpdatedProjectNames] = useState(true);
  const [showBranchNames, setShowBranchNames] = useState(false);
  const [updatedBucketsCollapsed, setUpdatedBucketsCollapsed] = useState<
    Partial<Record<SidebarUpdatedBucketKey, boolean>>
  >(() => initialUpdatedBucketsCollapsed ?? {});
  const handleToggleUpdatedBucket = (key: SidebarUpdatedBucketKey) => {
    setUpdatedBucketsCollapsed((prev) => ({
      ...prev,
      [key]: !isSidebarBucketCollapsed(key, prev),
    }));
  };
  const nextSessionIdRef = useRef(1);

  useEffect(() => {
    if (args.organizeMode) setOrganizeMode(args.organizeMode);
  }, [args.organizeMode]);
  useEffect(() => {
    if (args.chatScope) setChatScope(args.chatScope);
  }, [args.chatScope]);

  useEffect(() => {
    setSelectedSessionId(baseSessionListProps.selectedSessionId ?? null);
  }, [baseSessionListProps.selectedSessionId]);

  useEffect(() => {
    setRepos(baseSessionListProps.repos);
  }, [baseSessionListProps.repos]);

  useEffect(() => {
    setTasks(baseSessionListProps.sessions);
  }, [baseSessionListProps.sessions]);

  const toggleRepoCollapsed = (repoFullName: string) => {
    setRepos((prev) =>
      prev.map((repo) =>
        repo.repoFullName === repoFullName ? { ...repo, collapsed: !repo.collapsed } : repo
      )
    );
  };

  const archiveTask = (sessionId: string) => {
    setTasks((prev) => prev.filter((task) => task.sessionId !== sessionId));
    setSelectedSessionId((prev) => (prev === sessionId ? null : prev));
  };

  const togglePinned = (sessionId: string, nextPinned: boolean) => {
    setTasks((prev) =>
      prev.map((task) => (task.sessionId === sessionId ? { ...task, isPinned: nextPinned } : task))
    );
  };

  const createTask = (repoFullName?: string) => {
    const nextId = nextSessionIdRef.current++;
    const normalizedRepoFullName =
      typeof repoFullName === 'string' ? repoFullName.trim() || undefined : undefined;
    const sessionId = `new-task-${nextId}`;

    setTasks((prev) => [
      {
        sessionId,
        title: normalizedRepoFullName ? `New task in ${normalizedRepoFullName}` : 'New chat task',
        repoFullName: normalizedRepoFullName ?? null,
        branchName: normalizedRepoFullName ? `feat/new-task-${nextId}` : '',
        latestMessageAt: Date.now(),
        addedLines: 0,
        deletedLines: 0,
        isWorking: false,
        hasUnreadMessages: true,
        isOffline: false,
        isWaitingPermission: false,
      },
      ...prev,
    ]);
    setSelectedSessionId(sessionId);
  };

  const allSidebarItems = useMemo<SidebarUpdatedItem[]>(
    () =>
      buildDemoUpdatedItems(sessions, chatScope).map((item) => ({
        ...item,
        ...statusById[item.id],
      })),
    [sessions, chatScope, statusById]
  );
  const pinnedItems = useMemo(
    () => allSidebarItems.filter((item) => item.isPinned),
    [allSidebarItems]
  );
  const updatedItems = useMemo(
    () => allSidebarItems.filter((item) => !item.isPinned),
    [allSidebarItems]
  );
  const tiers = useMemo(
    () => buildStatusViewTiers(updatedItems.map(toStatusViewSession), NOW),
    [updatedItems]
  );
  const wokenSessionIds = useMemo(
    () =>
      sidebarWokenSessionIds({
        pinned: [],
        ...tiers,
        canManageSections: false,
        nextChangeAt: null,
      }),
    [tiers]
  );
  const workspaceTasks = useMemo(() => {
    const excluded = new Set([
      ...flattenStatusViewRows(tiers.later).map((row) => row.id),
      ...flattenStatusViewRows(tiers.settled).map((row) => row.id),
    ]);
    return sessions
      .filter((task) => !task.isPinned && !excluded.has(task.sessionId))
      .map((task) => {
        const status = statusById[task.sessionId];
        return status
          ? {
              ...task,
              snoozedUntil: status.snoozedUntil ?? undefined,
              settledAt: status.settledAt ?? undefined,
            }
          : task;
      });
  }, [sessions, statusById, tiers]);
  const isMobile = useIsMobile();

  const sidebar = (
    <LoroSidebar
      {...args}
      activeNav={activeNav}
      currentWorkspaceId={workspaceId}
      organizeMode={organizeMode}
      chatScope={chatScope}
      pinnedItems={pinnedItems}
      pinnedSectionCollapsed={pinnedSectionCollapsed}
      updatedItems={updatedItems}
      statusTiers={tiers}
      statusNow={new Date(NOW)}
      onMarkSectionRead={(ids) =>
        setTasks((rows) =>
          rows.map((row) =>
            ids.includes(row.sessionId) ? { ...row, hasUnreadMessages: false } : row
          )
        )
      }
      onArchiveSettled={(targets) =>
        setTasks((rows) => rows.filter((row) => !targets.some(({ id }) => id === row.sessionId)))
      }
      updatedSelectedItemId={selectedSessionId}
      updatedBucketsCollapsed={updatedBucketsCollapsed}
      onOrganizeModeChange={setOrganizeMode}
      showUpdatedProjectNames={showUpdatedProjectNames}
      onShowUpdatedProjectNamesChange={setShowUpdatedProjectNames}
      showBranchNames={showBranchNames}
      onShowBranchNamesChange={setShowBranchNames}
      onChatScopeChange={setChatScope}
      onSelectUpdatedItem={setSelectedSessionId}
      onTogglePinnedSection={() => setPinnedSectionCollapsed((prev) => !prev)}
      onToggleUpdatedBucket={handleToggleUpdatedBucket}
      onArchiveUpdatedItem={archiveTask}
      onToggleUpdatedItemPinned={togglePinned}
      onSnoozeUpdatedItem={(id, snoozedUntil) =>
        setStatusById((prev) => ({
          ...prev,
          [id]: { ...prev[id], snoozedUntil, settledAt: undefined },
        }))
      }
      onSettleUpdatedItem={(id) =>
        setStatusById((prev) => ({
          ...prev,
          [id]: { ...prev[id], snoozedUntil: undefined, settledAt: NOW },
        }))
      }
      onMoveUpdatedItemToFocus={(id) =>
        setStatusById((prev) => ({
          ...prev,
          [id]: { ...prev[id], snoozedUntil: undefined, settledAt: undefined },
        }))
      }
      sessionListProps={{
        sessions: workspaceTasks,
        repos,
        isLoading: baseSessionListProps.isLoading,
        chatsCollapsed,
        selectedSessionId,
        onSelect: setSelectedSessionId,
        onToggleRepoCollapsed: toggleRepoCollapsed,
        onToggleChatsCollapsed: () => setChatsCollapsed((prev) => !prev),
        onArchiveSession: archiveTask,
        onTogglePinSession: togglePinned,
        onNew: createTask,
        onMoveRepo: (move: SessionListRepoMove) => setRepos(move.nextRepos),
      }}
      onWorkspaceSelected={setWorkspaceId}
      onHomeClicked={() => setActiveNav('home')}
      onArchiveClicked={() => setActiveNav('archive')}
      // Production always mounts the Schedules nav row (`loro-app-sidebar`).
      onSchedulesClicked={() => setActiveNav('schedules')}
    />
  );

  // Mobile preview: the production sidebar fills the MobileSidebarDrawer panel
  // (full width, no shoulder padding, no adjacent content card). We mirror that
  // here so the screenshots reflect production layout instead of a squeezed
  // desktop column with truncated labels.
  if (isMobile) {
    return (
      <div {...stylex.props(storyLayout.frame)}>
        <div {...stylex.props(storyLayout.frame2)}>{sidebar}</div>
      </div>
    );
  }

  // The window is the sidebar's ground and the page is a card set into it: the same
  // `WorkspaceCard` the shell uses (`web-workspace-layout.tsx`), so this shows the shell.
  const content = storyContent ?? (
    <div {...stylex.props(storyLayout.canvas)}>
      <div {...stylex.props(storyLayoutStyles.caption)}>Content</div>
      <div {...stylex.props(storyLayoutStyles.caption2)}>
        Use the filter button at the bottom-right of the sidebar to switch between Workspace and
        Updated organize modes, toggle My Tasks vs All Tasks, and control the row detail lines
        (project and branch) in the Details group.
      </div>
    </div>
  );
  return (
    <div {...stylex.props(storyLayout.row)}>
      <SidebarWokenSessionsSync wokenSessionIds={wokenSessionIds} />
      {sidebar}
      {besideSidebar}
      <WorkspaceCard>
        {fullApp ? <main {...stylex.props(storyLayout.element)}>{content}</main> : content}
      </WorkspaceCard>
    </div>
  );
}

const DEMO_LOCAL_KIND_TASK_IDS = new Set<string>(['task-5']);
const DEMO_OWNER_BY_TASK_ID: Record<string, string> = {
  'task-1': 'zxch3n',
  'task-2': 'zxch3n',
  'task-3': 'someone-else',
  'task-4': 'zxch3n',
  'task-5': 'zxch3n',
  'task-6': 'zxch3n',
  'task-7': 'someone-else',
};

function buildDemoUpdatedItems(
  source: SessionListRow[],
  scope: LoroSidebarChatScope
): SidebarUpdatedItem[] {
  // Storybook: "All Tasks" includes everyone; "My Tasks" hides items assigned to others.
  // We use a static owner-by-id map (above) so the toggle has a visible effect in the demo.
  const filtered = source.filter((task) => {
    if (scope === 'team') return true;
    const owner = DEMO_OWNER_BY_TASK_ID[task.sessionId] ?? 'zxch3n';
    return owner === 'zxch3n';
  });

  return filtered.map((task) => {
    const owner =
      scope === 'team'
        ? (task.owner ?? { name: DEMO_OWNER_BY_TASK_ID[task.sessionId] ?? 'zxch3n' })
        : null;
    if (DEMO_LOCAL_KIND_TASK_IDS.has(task.sessionId)) {
      return {
        id: task.sessionId,
        kind: 'local',
        title: task.title,
        sectionLabel: 'Local Projects · lody',
        subtitle: 'lody',
        latestMessageAt: task.latestMessageAt,
        isPinned: task.isPinned,
        isWorking: task.isWorking,
        isWorktree: task.isWorktree,
        hasUnreadMessages: task.hasUnreadMessages,
        isOffline: task.isOffline,
        isWaitingPermission: task.isWaitingPermission,
        owner,
        openedBySessionId: task.openedBySessionId ?? null,
        openedByRowSessionId: task.openedByRowSessionId ?? null,
      };
    }
    if (task.repoFullName) {
      return {
        id: task.sessionId,
        kind: 'github',
        title: task.title,
        sectionLabel: task.repoFullName,
        subtitle: task.repoFullName,
        latestMessageAt: task.latestMessageAt,
        isPinned: task.isPinned,
        isWorking: task.isWorking,
        isWorktree: task.isWorktree,
        hasUnreadMessages: task.hasUnreadMessages,
        isOffline: task.isOffline,
        isWaitingPermission: task.isWaitingPermission,
        openedBySessionId: task.openedBySessionId ?? null,
        openedByRowSessionId: task.openedByRowSessionId ?? null,
        prStatus: task.prStatus,
        prCiState: task.prCiState,
        prNumber: task.prNumber,
        prUrl: task.prUrl ?? null,
        owner,
        addedLines: task.addedLines,
        deletedLines: task.deletedLines,
      };
    }
    return {
      id: task.sessionId,
      kind: 'chat',
      title: task.title,
      sectionLabel: 'Chats',
      subtitle: null,
      latestMessageAt: task.latestMessageAt,
      isPinned: task.isPinned,
      isWorking: task.isWorking,
      hasUnreadMessages: task.hasUnreadMessages,
      isOffline: task.isOffline,
      isWaitingPermission: task.isWaitingPermission,
      owner,
      openedBySessionId: task.openedBySessionId ?? null,
      openedByRowSessionId: task.openedByRowSessionId ?? null,
    };
  });
}

export const Default: Story = {
  render: (args) => <WithProjectsLayout {...args} />,
  args: {
    workspaceName: 'Lody',
    userEmail: 'zixuan@loro.dev',
    repoSections: [],
    chats: [],
    workspaces: [
      { id: 'ws-1', name: 'Lody', planTier: 'plus', memberCount: 3 },
      { id: 'ws-2', name: 'Acme Studio' },
      { id: 'ws-3', name: 'Demo', planTier: 'enterprise' },
    ],
    currentWorkspaceId: 'ws-1',
    sessionListProps: demoTaskListProps,
    onInviteClicked: () => {},
    onLinkRepoClicked: () => {},
    onSettingsClicked: () => {},
    onRequestCollapse: () => {},
  },
};

/** The current workspace is end-to-end encrypted: a lock beside its name, explained on hover. */
export const EncryptedWorkspace: Story = {
  ...Default,
  args: {
    ...Default.args,
    workspaceName: 'Cipher Lab',
    workspaces: [
      { id: 'ws-e2ee', name: 'Cipher Lab', memberCount: 3, encrypted: true },
      { id: 'ws-1', name: 'Lody', planTier: 'plus' },
      { id: 'ws-2', name: 'Acme Studio' },
    ],
    currentWorkspaceId: 'ws-e2ee',
  },
};

/** The workspace menu lets other devices in, and says which encrypted workspace
 * this computer does not open yet, and which one it was let into meanwhile. */
export const EncryptedWorkspaceMenu: Story = {
  ...EncryptedWorkspace,
  args: {
    ...EncryptedWorkspace.args,
    workspaces: [
      { id: 'ws-e2ee', name: 'Cipher Lab', memberCount: 3, encrypted: true },
      {
        id: 'ws-studio',
        name: 'Studio for Encrypted Field Recordings',
        encrypted: true,
        detail: 'Not open on this computer yet',
      },
      { id: 'ws-acme', name: 'Acme', encrypted: true, detail: 'Ready to open' },
      { id: 'ws-1', name: 'Lody', planTier: 'plus' },
    ],
    workspaceMenuItems: <E2eeAddDeviceMenuItems />,
  },
  decorators: [
    (Story) => (
      <E2eeDeviceRequestsContext.Provider
        value={{
          count: 0,
          review: () => {},
          addPhone: () => {},
          addComputer: () => {},
        }}
      >
        <Story />
      </E2eeDeviceRequestsContext.Provider>
    ),
  ],
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByTestId('workspace-ready'));
  },
};

/** The encrypted workspace cannot reach the server: hover "离线" for how long, and how
 * long this machine can keep working from its outage window. */
export const EncryptedWorkspaceOffline: Story = {
  ...EncryptedWorkspace,
  args: {
    ...EncryptedWorkspace.args,
    connectionUiState: 'offline',
    offlineDetail: (
      <E2eeOfflineSummaryText
        window={{ executionUntilMs: 3 * 3_600_000 + 12 * 60_000, offlineSinceMs: -48 * 60_000 }}
        now={0}
      />
    ),
  },
};

function NarrowThreeColumnLayout(args: Parameters<typeof LoroSidebar>[0]) {
  const [width, setWidth] = useAtom(sidebarLastWidthAtom);
  return (
    <div {...stylex.props(themeStyles.glyph)}>
      <WorkspaceSidebarHarness
        {...args}
        fullApp
        defaultWidth={width || undefined}
        onWidthChange={setWidth}
        storyContent={
          <DesktopSessionDetailLayout
            defaultSizes={{ main: 50, sidebar: 50 }}
            topBar={null}
            chatSurfaces={
              <section aria-label="Conversation" {...stylex.props(themeStyles.glyph2)}>
                Conversation
              </section>
            }
            secondaryPanel={
              <section aria-label="iOS Simulator" {...stylex.props(themeStyles.glyph2)}>
                iOS Simulator
              </section>
            }
            terminalDock={null}
            sidebarOpen
            onSidebarCollapse={() => {}}
            deleteConfirmDialog={null}
          />
        }
      />
    </div>
  );
}

export const NarrowThreeColumn: Story = {
  render: (args) => <NarrowThreeColumnLayout {...args} />,
  args: Default.args,
};

/**
 * Today pinned beside the sidebar: its own page card, set into the window
 * ground like the main card, with 4px of ground between the two.
 */
export const PinnedToday: Story = {
  render: (args) => (
    <StoryLayout
      {...args}
      besideSidebar={
        <TodayPinnedCard
          width={360}
          anchored
          label="Today"
          sash={<TodayColumnSash width={360} onWidthChange={() => {}} label="Resize Today" />}
        >
          <PinnedTodayToolbar />
          <TodayDayStreamDemo dates={TodayWithEarlierDay.args!.dates!} />
        </TodayPinnedCard>
      }
    />
  ),
  args: {
    ...Default.args!,
    onTodayClicked: () => {},
  },
};

export const WorkspaceSyncing: Story = {
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...Default.args!,
    connectionUiState: 'online',
    workspaceSyncing: true,
    sessionListProps: {
      ...demoTaskListProps,
      sessions: [],
      repos: [],
      isLoading: true,
    },
  },
};

/** My Tasks removed every Workspace section; the recovery action switches to All Tasks. */
export const FilteredWorkspaceEmpty: Story = {
  name: 'Workspace · filtered empty',
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...Default.args!,
    chatScope: 'my',
    pinnedItems: [],
    sessionListProps: {
      sessions: [],
      repos: [],
    },
  },
};

/** All Tasks is selected, but the workspace genuinely has no tasks yet. */
export const WorkspaceEmpty: Story = {
  name: 'Workspace · empty',
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...FilteredWorkspaceEmpty.args!,
    chatScope: 'team',
  },
};

export const ElectronAlwaysVisibleCollapseToggle: Story = {
  render: (args) => <WithProjectsLayout {...args} />,
  args: {
    ...Default.args!,
    isElectron: true,
  },
};

export const ElectronMacOSCollapseToggle: Story = {
  render: (args) => <WithProjectsLayout {...args} />,
  args: {
    ...Default.args!,
    isElectron: true,
    // Pins the collapse toggle to the macOS traffic-light centerline (y=23,
    // see `trafficLightPosition` in apps/electron/src/main/window.ts).
    isElectronMacOS: true,
  },
};

/** A page with the list collapsed, as the workspace layout frames it. */
function CollapsedPage() {
  const [store] = useState(() => {
    const next = createStore();
    next.set(sidebarCollapsedAtom, true);
    return next;
  });
  return (
    <Provider store={store}>
      <div style={{ position: 'relative', display: 'flex', flex: 1, minWidth: 0 }}>
        <WorkspaceCard>
          <CollapsedSidebarShellFrame>{null}</CollapsedSidebarShellFrame>
        </WorkspaceCard>
      </div>
    </Provider>
  );
}

/** The navigation rail beside the list; the discs stand where macOS draws the window buttons. */
function WithNavigationRail({ collapsed, ...args }: LoroSidebarProps & { collapsed?: boolean }) {
  const { t } = useTranslation();
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [workspaceId, setWorkspaceId] = useState(args.currentWorkspaceId);
  const workspace = args.workspaces.find((ws) => ws.id === workspaceId);
  const labels = useMemo(
    () => ({
      ...args.labels,
      home: args.labels?.home ?? t('sidebar.home', 'New chat'),
      inviteMembers:
        args.labels?.inviteMembers ?? t('organization.inviteMembers', 'Invite members'),
    }),
    [args.labels, t]
  );
  return (
    <div
      {...stylex.props(navigationRailChromeStyles.surface)}
      style={{ position: 'relative', display: 'flex', height: 640, width: 800 }}
    >
      <div ref={setContainer} style={{ height: '100%', width: NAVIGATION_RAIL_WIDTH }} />
      <WorkspaceColumns shared mode={collapsed ? 'collapsed' : 'list'}>
        {container ? (
          <div style={{ display: collapsed ? 'none' : 'contents' }}>
            <LoroSidebar
              {...args}
              labels={labels}
              currentWorkspaceId={workspaceId}
              workspaceName={workspace?.name ?? args.workspaceName}
              onWorkspaceSelected={setWorkspaceId}
              rail={{
                container,
                section: 'session',
                sectionIsCurrent: true,
                onSectionClicked: () => {},
                botBadge: 0,
                botList: null,
                onCreateBot: () => {},
                onAddProvider: () => {},
                onConnectFolder: () => {},
                onConnectGithub: args.onLinkRepoClicked,
              }}
            />
          </div>
        ) : null}
        {collapsed ? <CollapsedPage /> : <WorkspaceCard>{null}</WorkspaceCard>}
      </WorkspaceColumns>
      {[8, 26, 44].map((left) => (
        <span
          key={left}
          data-story-window-button=""
          style={{
            position: 'absolute',
            top: 10,
            left,
            zIndex: 20,
            width: 14,
            height: 14,
            borderRadius: '50%',
            background: 'hsl(var(--status-warning, 40 90% 55%))',
          }}
        />
      ))}
    </div>
  );
}

/** The list collapsed: the page beside the rail starts clear of the window buttons. */
export const NavigationRailCollapsedOnMacOS: Story = {
  render: (args) => <WithNavigationRail {...args} collapsed />,
  args: { ...Default.args!, isElectron: true, isElectronMacOS: true },
};

export const NavigationRailOnMacOS: Story = {
  render: (args) => (
    <WithDesktopCommands>
      <WithNavigationRail {...args} />
    </WithDesktopCommands>
  ),
  args: { ...Default.args!, isElectron: true, isElectronMacOS: true },
};

/**
 * Desktop macOS with the registry's built-in commands, so navigation rows have
 * live bindings: hover New chat, Today or Search to see the shortcut pill.
 */
function WithDesktopCommands(props: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const host = window as {
      __LODY_ELECTRON__?: boolean;
      __LODY_PLATFORM__?: { os?: string };
    };
    const previous = { electron: host.__LODY_ELECTRON__, platform: host.__LODY_PLATFORM__ };
    host.__LODY_ELECTRON__ = true;
    host.__LODY_PLATFORM__ = { os: 'darwin' };
    __resetPlatformCacheForTests();
    registerBuiltInCommands();
    setReady(true);
    return () => {
      unregisterBuiltInCommands();
      host.__LODY_ELECTRON__ = previous.electron;
      host.__LODY_PLATFORM__ = previous.platform;
      __resetPlatformCacheForTests();
    };
  }, []);
  return ready ? props.children : null;
}

export const NavigationShortcuts: Story = {
  render: (args) => (
    <WithDesktopCommands>
      <WithProjectsLayout {...args} />
    </WithDesktopCommands>
  ),
  args: {
    ...Default.args!,
    onTodayClicked: () => {},
  },
};

/** Compact builder for the opened-by demo rows below. */
function buildOpenedDemoRow(
  sessionId: string,
  title: string,
  openedBySessionId: string | undefined,
  minutesAgo: number,
  overrides: Partial<SessionListRow> = {}
): SessionListRow {
  return {
    sessionId,
    title,
    repoFullName: 'loro-dev/loro',
    branchName: `feat/${sessionId}`,
    latestMessageAt: NOW - minutesAgo * 60 * 1000,
    addedLines: 0,
    deletedLines: 0,
    isWorking: false,
    hasUnreadMessages: false,
    isOffline: false,
    isWaitingPermission: false,
    ...(openedBySessionId ? { openedBySessionId, openedByRowSessionId: openedBySessionId } : {}),
    ...overrides,
  };
}

const demoUpdatedTaskListProps: SessionListProps = {
  ...demoTaskListProps,
  sessions: [
    {
      sessionId: 'task-1',
      title: 'Browser notifications',
      repoFullName: 'loro-dev/loro',
      branchName: 'feat/browser-notifications',
      prUrl: 'https://github.com/loro-dev/loro/pull/123',
      prStatus: 'open',
      latestMessageAt: NOW - 30 * 60 * 1000, // 30m -> today
      addedLines: 123,
      deletedLines: 912,
      isWorking: true,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
      isPinned: true,
    },
    {
      sessionId: 'task-2',
      title: 'Flock meta persistence',
      repoFullName: 'loro-dev/loro',
      branchName: 'feat/meta-persistence',
      prUrl: 'https://github.com/loro-dev/loro/pull/456',
      prStatus: 'merged',
      latestMessageAt: NOW - 3 * 60 * 60 * 1000, // 3h -> today
      addedLines: 456,
      deletedLines: 12,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-3',
      title: 'Why frontend crash',
      repoFullName: 'loro-dev/loro',
      branchName: 'fix/frontend-crash',
      prUrl: 'https://github.com/loro-dev/loro/pull/789',
      prStatus: 'closed',
      latestMessageAt: NOW - 2 * 24 * 60 * 60 * 1000, // 2d -> this week
      addedLines: 0,
      deletedLines: 0,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: true,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-4',
      title: 'Fix Data Persistence Issue',
      repoFullName: 'wibus-wee/lody',
      branchName: 'fix/data-persistence',
      prUrl: 'https://github.com/wibus-wee/lody/pull/78',
      prStatus: 'open',
      latestMessageAt: NOW - 4 * 24 * 60 * 60 * 1000, // 4d -> this week
      addedLines: 456,
      deletedLines: 12,
      isWorking: false,
      hasUnreadMessages: true,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-8',
      title: 'Polish repository identity',
      repoFullName: 'wibus-wee/lody',
      branchName: 'feat/repository-identity',
      latestMessageAt: NOW - 45 * 60 * 1000,
      addedLines: 84,
      deletedLines: 21,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-9',
      title: 'Reduce sidebar visual weight',
      repoFullName: 'LodyAI/Lody',
      branchName: 'fix/sidebar-visual-weight',
      latestMessageAt: NOW - 5 * 60 * 60 * 1000,
      addedLines: 36,
      deletedLines: 18,
      isWorking: true,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-10',
      title: 'Tune virtualized list rendering',
      repoFullName: 'facebook/react',
      branchName: 'perf/virtualized-list',
      latestMessageAt: NOW - 26 * 60 * 60 * 1000,
      addedLines: 212,
      deletedLines: 97,
      isWorking: false,
      hasUnreadMessages: true,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-11',
      title: 'Review deployment preview',
      repoFullName: 'vercel/next.js',
      branchName: 'chore/preview-review',
      latestMessageAt: NOW - 3 * 24 * 60 * 60 * 1000,
      addedLines: 19,
      deletedLines: 4,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: true,
    },
    {
      sessionId: 'task-12',
      title: 'Improve formatter diagnostics',
      repoFullName: 'biomejs/biome',
      branchName: 'feat/formatter-diagnostics',
      latestMessageAt: NOW - 8 * 24 * 60 * 60 * 1000,
      addedLines: 148,
      deletedLines: 63,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-5',
      title: 'Local — refactor outbox',
      repoFullName: null,
      branchName: '',
      latestMessageAt: NOW - 6 * 60 * 60 * 1000, // 6h -> today, kind: local
      addedLines: 0,
      deletedLines: 0,
      isWorking: false,
      isWorktree: true,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-6',
      title: 'Temperature of the sun',
      repoFullName: null,
      branchName: '',
      latestMessageAt: NOW - 90 * 60 * 1000, // 90m -> today, kind: chat
      addedLines: 0,
      deletedLines: 0,
      isWorking: false,
      hasUnreadMessages: true,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'task-7',
      title: 'How to design workflow',
      repoFullName: '',
      branchName: '',
      latestMessageAt: NOW - 12 * 24 * 60 * 60 * 1000, // 12d -> older, kind: chat
      addedLines: 0,
      deletedLines: 0,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
  ],
};

/**
 * Demonstrates the "Updated" organize mode: a flat recency-sorted list. Top-level
 * rows are two lines — title, then folder / GitHub owner mark + project name —
 * because the list mixes every project. Nested opened Sessions stay one line.
 * Hover info card still carries time / repo / branch / PR / diff.
 */
export const UpdatedMode: Story = {
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...Default.args!,
    organizeMode: 'updated',
    chatScope: 'my',
    sessionListProps: demoUpdatedTaskListProps,
  },
};

/** Status groups conversations into Focus, Later and Settled. */
export const StatusMode: Story = {
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...UpdatedMode.args!,
    organizeMode: 'status',
  },
};

/** Hover a header to clear its unread dots. Settled has one conversation in each age range. */
export const SectionActions: Story = {
  render: (args) => (
    <StoryLayout
      {...args}
      storyStatus={{
        later: { snoozedUntil: NOW + 86_400_000 },
        recent: { settledAt: NOW - 2 * 86_400_000 },
        week: { settledAt: NOW - 10 * 86_400_000 },
        month: { settledAt: NOW - 31 * 86_400_000 },
      }}
    />
  ),
  args: {
    ...StatusMode.args!,
    sessionListProps: {
      repos: [{ repoFullName: 'loro-dev/loro', collapsed: false }],
      sessions: [
        buildOpenedDemoRow('pinned', 'Release plan', undefined, 3, {
          isPinned: true,
          hasUnreadMessages: true,
        }),
        buildOpenedDemoRow('focus', 'Review pull request', undefined, 15, {
          hasUnreadMessages: true,
        }),
        buildOpenedDemoRow('chat', 'Design notes', undefined, 25, {
          repoFullName: null,
          hasUnreadMessages: true,
        }),
        buildOpenedDemoRow('later', 'Update onboarding', undefined, 60, {
          hasUnreadMessages: true,
        }),
        buildOpenedDemoRow('recent', 'Write release notes', undefined, 3 * 1440, {
          hasUnreadMessages: true,
        }),
        buildOpenedDemoRow('week', 'Refresh screenshots', undefined, 11 * 1440),
        buildOpenedDemoRow('month', 'Fix project search', undefined, 32 * 1440),
      ],
    },
  },
};

const extractedSectionsStorySessions = {
  repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
  sessions: [
    buildOpenedDemoRow('pinned', 'Release 0.125 checklist', 'loro-dev/lody', 15, {
      isPinned: true,
      hasUnreadMessages: true,
    }),
    buildOpenedDemoRow('active-repo', 'Refactor sidebar Status view', 'loro-dev/lody', 8, {
      isWorking: true,
    }),
    buildOpenedDemoRow('active-chat', 'Draft release notes', undefined, 35, {
      repoFullName: null,
      hasUnreadMessages: true,
    }),
    buildOpenedDemoRow(
      'woken-repo',
      'Review mobile drawer spacing notes',
      'loro-dev/lody',
      3 * 1440,
      {
        prUrl: 'https://github.com/loro-dev/lody/pull/418',
        prStatus: 'open',
        prCiState: 's',
      }
    ),
    buildOpenedDemoRow('later-repo', 'Re-run flaky Safari suite', 'loro-dev/lody', 180, {
      prUrl: 'https://github.com/loro-dev/lody/pull/412',
      prStatus: 'open',
      prCiState: 's',
    }),
    buildOpenedDemoRow('later-chat', 'Follow up with design on drawer', undefined, 300, {
      repoFullName: null,
    }),
    buildOpenedDemoRow('settled-recent', 'Ship fractional-index sections', 'loro-dev/lody', 720, {
      prUrl: 'https://github.com/loro-dev/lody/pull/398',
      prStatus: 'merged',
      prCiState: 's',
    }),
    buildOpenedDemoRow('settled-old', 'Clean up deprecated CLI flags', undefined, 10 * 1440, {
      repoFullName: null,
    }),
  ],
};

const extractedSectionsStoryStatus = {
  'woken-repo': { snoozedUntil: NOW - 2 * 3_600_000 },
  'later-repo': { snoozedUntil: NOW + 2 * 3_600_000 },
  'later-chat': { snoozedUntil: NOW + 3 * 86_400_000 },
  'settled-recent': { settledAt: NOW - 2 * 3_600_000 },
  'settled-old': { settledAt: NOW - 2 * 86_400_000 },
};

/** Workspace mode extracts snoozed conversations into Later ahead of Settled. */
export const WorkspaceLaterAndSettled: Story = {
  render: (args) => (
    <StoryLayout
      {...args}
      storyStatus={extractedSectionsStoryStatus}
      initialUpdatedBucketsCollapsed={{ later: false, settled: false }}
    />
  ),
  args: {
    ...Default.args!,
    organizeMode: 'workspace',
    chatScope: 'my',
    sessionListProps: extractedSectionsStorySessions,
  },
};

/** Updated mode extracts snoozed conversations into Later ahead of Settled. */
export const UpdatedLaterAndSettled: Story = {
  render: (args) => (
    <StoryLayout
      {...args}
      storyStatus={extractedSectionsStoryStatus}
      initialUpdatedBucketsCollapsed={{ later: false, settled: false }}
    />
  ),
  args: {
    ...UpdatedMode.args!,
    organizeMode: 'updated',
    chatScope: 'my',
    sessionListProps: extractedSectionsStorySessions,
  },
};

const ownerFilterStoryMembers = [
  { userId: 'u-me', name: 'Sam Lee', isCurrentUser: true },
  { userId: 'u-alice', name: 'Alice Wang' },
  { userId: 'u-bob', name: 'Bob Chen' },
  { userId: 'u-carol', name: 'Carol Liu' },
];

/** Status view narrowed to two teammates: the applied filter sits above the list. */
export const StatusModeOwnerFilter: Story = {
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...StatusMode.args!,
    chatScope: 'team',
    chatScopeNarrowed: true,
    desktopFilterBar: (
      <SidebarOwnerFilterBar
        members={ownerFilterStoryMembers}
        selectedMemberIds={['u-alice', 'u-bob']}
        onToggleMember={() => {}}
        onClear={() => {}}
      />
    ),
  },
};

const machineFilterStoryMachines: SidebarFilterMachine[] = [
  { machineId: 'm-local', name: 'MacBook Pro', online: true, isCurrentMachine: true },
  { machineId: 'm-studio', name: 'Mac Studio', online: true },
  { machineId: 'm-cloud', name: 'prod-us-west-arm64-builder-01', online: true },
  { machineId: 'm-gpu', name: 'GPU Rig 02', online: true },
  { machineId: 'm-old', name: 'Linux Box', online: false },
  { machineId: 'm-mini', name: 'Home Mac mini', online: false },
  { machineId: 'm-ci', name: 'Build Runner A', online: true },
  { machineId: 'm-stage', name: 'Staging Node 04', online: false },
];

/** Status view narrowed by Machine filter: single tactile chip above the list. */
export const StatusModeMachineFilter: Story = {
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...StatusMode.args!,
    chatScope: 'team',
    chatScopeNarrowed: true,
    desktopFilterBar: (
      <SidebarMachineFilterBar
        machines={machineFilterStoryMachines}
        selectedMachineIds={['m-local', 'm-studio', 'm-old']}
        onToggleMachine={() => {}}
        onClear={() => {}}
      />
    ),
  },
};

/** Status view narrowed by both Owner and Machine filters on one single row. */
export const StatusModeOwnerAndMachineFilter: Story = {
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...StatusMode.args!,
    chatScope: 'team',
    chatScopeNarrowed: true,
    desktopFilterBar: (
      <Tooltip.Provider delay={300}>
        <div {...stylex.props(filterChipStyles.row)}>
          <SidebarOwnerFilterBar
            members={ownerFilterStoryMembers}
            selectedMemberIds={['u-alice', 'u-bob']}
            onToggleMember={() => {}}
            onClear={() => {}}
            inline
            compact
          />
          <SidebarMachineFilterBar
            machines={machineFilterStoryMachines}
            selectedMachineIds={[
              'm-local',
              'm-studio',
              'm-cloud',
              'm-gpu',
              'm-old',
              'm-mini',
              'm-ci',
              'm-stage',
            ]}
            onToggleMachine={() => {}}
            onClear={() => {}}
            inline
            compact
          />
        </div>
      </Tooltip.Provider>
    ),
  },
};

/**
 * Full review surface for Updated mode. It keeps the mixed project list,
 * Pinned section, Chats, local project, repository avatars, active row, and
 * status variants beside the same production-mirroring session-page harness
 * used by the conversation stories. The Details switches (project and branch
 * segments) remain interactive in the view menu.
 */
export const UpdatedModeShowProjectOverview: Story = {
  name: 'Updated Mode · Show Project Overview',
  render: (args) => (
    <StoryLayout
      {...args}
      fullApp
      storyContent={
        <SessionConversationStoryHarness
          state="idle"
          frame="desktop"
          embedded
          sessionTitle="Polish repository identity"
          repoFullName="wibus-wee/lody"
          branchName="feat/repository-identity"
          composerText="Review the project labels and visual hierarchy in the Updated sidebar."
        />
      }
    />
  ),
  args: {
    ...UpdatedMode.args!,
    chatScope: 'team',
    sessionListProps: {
      ...demoUpdatedTaskListProps,
      selectedSessionId: 'task-8',
    },
  },
  globals: { theme: 'light' },
};

/**
 * Updated mode with MCP-opened independent Sessions. `task-2` opened three of
 * them, so they indent beneath it with a disclosure chevron and tree connector
 * lines. `task-1` is PINNED, so it renders in the Pinned section while the
 * Session it opened stays a top-level row in Updated — nesting never crosses a
 * section boundary. `orphan-updated` was opened by a Session that is not in
 * this list at all and falls back to top-level too.
 *
 * `stale-opener` is the ordering case: it is the oldest row here, but the
 * Session it opened is the newest, so the whole group still sorts to the top —
 * Updated mode stays a recency list. It is also WORKING, so its leading slot
 * shows the status spinner instead of the disclosure chevron (loading
 * outranks folding; collapse stays in the row's context menu).
 */
export const UpdatedModeOpenedSessions: Story = {
  name: 'Updated Mode · Opened Sessions (MCP)',
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...UpdatedMode.args!,
    sessionListProps: {
      ...demoUpdatedTaskListProps,
      sessions: [
        ...demoUpdatedTaskListProps.sessions,
        buildOpenedDemoRow('opened-tests', 'Write the migration tests', 'task-2', 45, {
          isWorking: true,
          addedLines: 38,
          deletedLines: 4,
        }),
        buildOpenedDemoRow('opened-docs', 'Update the persistence docs', 'task-2', 70, {
          hasUnreadMessages: true,
        }),
        buildOpenedDemoRow('opened-audit', 'Audit archive + scope behavior', 'task-2', 110, {
          addedLines: 12,
          deletedLines: 3,
        }),
        // Opener (`task-1`) is pinned into the other section — stays top-level.
        buildOpenedDemoRow('opened-across-section', 'Opened by a pinned session', 'task-1', 150),
        // Precise opener is a child Tab of `task-2`; the row nests under `task-2`.
        {
          ...buildOpenedDemoRow('opened-from-child-tab', 'Opened from a child tab', undefined, 130),
          openedBySessionId: 'task-2-child-tab',
          openedByRowSessionId: 'task-2',
        },
        buildOpenedDemoRow(
          'orphan-updated',
          'Opened by an archived session',
          'missing-opener',
          190
        ),
        buildOpenedDemoRow('stale-opener', 'Long-running orchestration', undefined, 6 * 24 * 60, {
          isWorking: true,
        }),
        buildOpenedDemoRow('stale-opened', 'Just finished a subtask', 'stale-opener', 2),
      ],
    },
  },
};

/**
 * Variant of UpdatedMode showing the team scope (All Tasks).
 */
export const UpdatedModeTeam: Story = {
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...UpdatedMode.args!,
    chatScope: 'team',
  },
};

export const ExternalHistoryProviders: Story = {
  render: (args) => <StoryLayout {...args} />,
  args: {
    ...Default.args!,
    sessionListProps: externalHistoryTaskListProps,
  },
};

const demoMachineId = 'machine-demo' as MachineId;

const demoProjects: LocalProjectMeta[] = [
  {
    id: 'proj-lody' as LocalProjectId,
    name: 'lody',
    rootPath: '/Users/developer/Code/lody',
    createdAtMs: NOW - 30 * 24 * 60 * 60 * 1000,
  },
  {
    id: 'proj-loro' as LocalProjectId,
    name: 'loro',
    rootPath: '/Users/developer/Code/loro',
    createdAtMs: NOW - 60 * 24 * 60 * 60 * 1000,
  },
];

// A couple of local-project sessions so the single-line local row is exercised:
// one running inside a worktree (shows the FolderTree mode icon) and one plain
// local session (no mode icon). Live status is empty in the story, so the leading
// status slot stays empty here.
const demoLocalSessions: SessionMeta[] = [
  {
    id: 'local-sess-worktree' as SessionId,
    machineId: demoMachineId,
    createdAt: new Date(NOW - 3 * 60 * 60 * 1000).toISOString(),
    userId: 'user-demo',
    cliType: 'builtin',
    agentType: 'claude',
    title: 'Refactor persistence layer',
    branchName: 'feat/persistence-refactor',
    isWorktree: true,
    lastMessageAt: NOW - 3 * 60 * 60 * 1000,
  },
  // Independent Session opened by an agent running inside a CHILD TAB of
  // `local-sess-worktree`. Its precise opener is the Tab (`demoChildTabSession`
  // below), which has no sidebar row of its own — so the sidebar nests it under
  // the Tab's ROOT Session while "Go to Opener Session" still targets the Tab.
  {
    id: 'local-sess-opened-from-tab' as SessionId,
    machineId: demoMachineId,
    createdAt: new Date(NOW - 25 * 60 * 1000).toISOString(),
    userId: 'user-demo',
    cliType: 'builtin',
    agentType: 'claude',
    title: 'Opened from a child tab',
    openedBySessionId: 'local-sess-child-tab' as SessionId,
    lastMessageAt: NOW - 25 * 60 * 1000,
  },
  // Independent Sessions the first one opened through the `lody_session_create`
  // MCP tool: they indent under it, but keep their own lifecycle and row.
  {
    id: 'local-sess-opened-tests' as SessionId,
    machineId: demoMachineId,
    createdAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
    userId: 'user-demo',
    cliType: 'builtin',
    agentType: 'claude',
    title: 'Write the migration tests',
    openedBySessionId: 'local-sess-worktree' as SessionId,
    isWorktree: true,
    lastMessageAt: NOW - 2 * 60 * 60 * 1000,
  },
  {
    id: 'local-sess-opened-docs' as SessionId,
    machineId: demoMachineId,
    createdAt: new Date(NOW - 90 * 60 * 1000).toISOString(),
    userId: 'user-demo',
    cliType: 'builtin',
    agentType: 'claude',
    title: 'Update the persistence docs',
    openedBySessionId: 'local-sess-worktree' as SessionId,
    lastMessageAt: NOW - 90 * 60 * 1000,
  },
  {
    id: 'local-sess-plain' as SessionId,
    machineId: demoMachineId,
    createdAt: new Date(NOW - 26 * 60 * 60 * 1000).toISOString(),
    userId: 'user-demo',
    cliType: 'builtin',
    agentType: 'claude',
    title: 'Tidy up logging output',
    isWorktree: false,
    lastMessageAt: NOW - 26 * 60 * 60 * 1000,
  },
];

/**
 * A child Tab of `local-sess-worktree`. Child Tabs are deliberately absent from
 * every sidebar list, so this one is NOT in `demoLocalSessions` — it exists only
 * in the resolver's session view, exactly as in production where the sidebar
 * reads rows from `sessionListAtom` and the resolver from `allActiveSessions`.
 */
const demoChildTabSession: SessionMeta = {
  id: 'local-sess-child-tab' as SessionId,
  machineId: demoMachineId,
  createdAt: new Date(NOW - 90 * 60 * 1000).toISOString(),
  userId: 'user-demo',
  cliType: 'builtin',
  agentType: 'claude',
  title: 'Child tab: try the alternative fix',
  parentSessionId: 'local-sess-worktree' as SessionId,
  lastMessageAt: NOW - 40 * 60 * 1000,
};

/** Mirrors `allActiveSessions`: sidebar rows PLUS the child Tabs they hide. */
const demoResolveOpenerRowId = buildSidebarOpenerRowResolver([
  ...demoLocalSessions,
  demoChildTabSession,
]);

type WorkspaceLocalProjectGroup = {
  machineId: MachineId;
  machineName: string;
  label: string;
  projects: LocalProjectMeta[];
};

type MachineProjectSessions = Readonly<Record<string, SessionMeta[]>>;

function ProductionLikeTopContent({
  chatSessions,
  selectedSessionId,
  onSelectSession,
  onArchiveSession,
  onNew,
  chatsCollapsed,
  onToggleChatsCollapsed,
  filterAction,
  localProjects = demoProjects,
  localProjectGroups,
  localProjectSessionsByKey,
  expandLocalProjects = false,
}: {
  chatSessions: SessionListRow[];
  selectedSessionId: string | null;
  onSelectSession: (id: string) => void;
  onArchiveSession: (id: string) => void;
  onNew: (repoFullName?: string) => void;
  chatsCollapsed: boolean;
  onToggleChatsCollapsed: () => void;
  filterAction?: ReactNode;
  localProjects?: LocalProjectMeta[];
  localProjectGroups?: WorkspaceLocalProjectGroup[];
  localProjectSessionsByKey?: MachineProjectSessions;
  expandLocalProjects?: boolean;
}) {
  const isMobile = useIsMobile();
  const projectGroups = useMemo(() => {
    const projects = localProjects ?? [];
    return (
      localProjectGroups ?? [
        {
          machineId: demoMachineId,
          machineName: 'Mac Studio',
          label: 'Local Projects',
          projects,
        },
        {
          machineId: 'machine-remote' as MachineId,
          machineName: 'MacBook Pro',
          label: 'MacBook Pro projects',
          projects: projects.slice(0, 1),
        },
      ]
    );
  }, [localProjectGroups, localProjects]);
  const [collapsedMachineGroups, setCollapsedMachineGroups] = useState<Record<string, boolean>>({});
  const projectCollapseStates = useMemo(
    () =>
      Object.fromEntries(
        projectGroups.flatMap((group) =>
          group.projects.map((project) => [
            `${group.machineId}:${project.id}`,
            !expandLocalProjects,
          ])
        )
      ),
    [expandLocalProjects, projectGroups]
  );
  const [collapsedProjects, setCollapsedProjects] =
    useState<Record<string, boolean>>(projectCollapseStates);
  const [collapsedOpenedBySessionIds, setCollapsedOpenedBySessionIds] = useState<
    Record<string, boolean>
  >({});
  const toggleOpenedBySessions = (openerSessionId: string) =>
    setCollapsedOpenedBySessionIds((prev) => ({
      ...prev,
      [openerSessionId]: !prev[openerSessionId],
    }));

  return (
    // Mirrors LoroAppSidebar's sidebarTopContent: sections carry their own
    // bottom margin — 12px expanded, 4px collapsed.
    <div>
      {chatSessions.length > 0 ? (
        <SessionList
          {...stylex.props(sidebarStory.section, chatsCollapsed && sidebarStory.collapsed)}
          sessions={chatSessions}
          repos={[]}
          chatsCollapsed={chatsCollapsed}
          selectedSessionId={selectedSessionId}
          onSelectSession={onSelectSession}
          onArchiveSession={onArchiveSession}
          onNew={onNew}
          onToggleChatsCollapsed={onToggleChatsCollapsed}
        />
      ) : null}

      <div>
        {projectGroups.map((group, groupIndex) => {
          const groupCollapsed = collapsedMachineGroups[group.machineId] ?? false;
          return (
            <div
              key={group.machineId}
              {...stylex.props(
                sidebarStory.section,
                sidebarStory.group,
                groupCollapsed && sidebarStory.collapsed
              )}
            >
              <div className={SIDEBAR_STICKY_SECTION_HEADER_CLASS}>
                <SidebarSectionHeader
                  label={group.label}
                  collapsed={groupCollapsed}
                  isMobile={isMobile}
                  toggleLabel="Toggle"
                  onToggleCollapsed={() =>
                    setCollapsedMachineGroups((previous) => ({
                      ...previous,
                      [group.machineId]: !groupCollapsed,
                    }))
                  }
                  action={
                    groupIndex === 0 ? (
                      <div {...stylex.props(storyLayout.row2)}>
                        <Button
                          type="button"
                          variant="ghost"
                          size="mini"
                          icon
                          aria-label="Import local project folder"
                        >
                          <FolderPlus
                            {...stylex.props(storyLayoutStylesStylesStyles.frame)}
                            strokeWidth={1.5}
                          />
                        </Button>
                        {filterAction}
                      </div>
                    ) : undefined
                  }
                />
              </div>
              {groupCollapsed ? null : (
                <div {...stylex.props(storySpacing.children)}>
                  {group.projects.map((project) => {
                    const key = `${group.machineId}:${project.id}`;
                    const collapsed = collapsedProjects[key] ?? false;
                    return (
                      <LocalProjectItem
                        key={key}
                        machineId={group.machineId}
                        machineName={group.machineName}
                        project={project}
                        canRemoveProject
                        collapsed={collapsed}
                        revealedRows={0}
                        isSelected={false}
                        sessionsForProject={
                          localProjectSessionsByKey?.[key] ??
                          (project.id === ('proj-lody' as LocalProjectId) &&
                          group.machineId === demoMachineId
                            ? demoLocalSessions
                            : [])
                        }
                        childSessionsByParent={new Map()}
                        liveSessionStatuses={EMPTY_LIVE_SESSION_STATUSES}
                        formattedPath={project.rootPath}
                        defaultSessionTitle="Untitled"
                        selectedSessionId={null}
                        removeProjectLabel="Remove folder"
                        archiveTooltipLabel="Archive"
                        archiveActionLabel="Archive"
                        archiveConfirmLabel="Confirm"
                        isMobile={isMobile}
                        toggleLabel="Toggle"
                        onNavigateProject={() => {}}
                        onNavigateSession={() => {}}
                        onArchive={() => {}}
                        collapsedOpenedBySessionIds={collapsedOpenedBySessionIds}
                        onToggleOpenedBySessions={toggleOpenedBySessions}
                        resolveOpenerRowId={demoResolveOpenerRowId}
                        onToggleCollapsed={() =>
                          setCollapsedProjects((previous) => ({
                            ...previous,
                            [key]: !(previous[key] ?? false),
                          }))
                        }
                        onShowMore={() => {}}
                        onShowLess={() => {}}
                        onRequestRemoval={() => {}}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export type WorkspaceSidebarHarnessProps = Parameters<typeof LoroSidebar>[0] & {
  storyContent?: ReactNode;
  fullApp?: boolean;
  localProjects?: LocalProjectMeta[];
  localProjectGroups?: WorkspaceLocalProjectGroup[];
  localProjectSessionsByKey?: MachineProjectSessions;
  expandLocalProjects?: boolean;
};

export function WorkspaceSidebarHarness({
  storyContent,
  fullApp = false,
  localProjects = demoProjects,
  localProjectGroups,
  localProjectSessionsByKey,
  expandLocalProjects = false,
  ...args
}: WorkspaceSidebarHarnessProps) {
  const baseSessionListProps = args.sessionListProps ?? demoTaskListProps;
  const [activeNav, setActiveNav] = useState<LoroSidebarNavKey>(args.activeNav ?? 'home');
  const [workspaceId, setWorkspaceId] = useState(args.currentWorkspaceId);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    baseSessionListProps.selectedSessionId ?? null
  );
  const [chatsCollapsed, setChatsCollapsed] = useState(false);
  const [githubCollapsed, setGithubCollapsed] = useState(false);
  const [sessions, setTasks] = useState<SessionListRow[]>(baseSessionListProps.sessions);
  // A story may drive the list over time (e.g. sessions finishing one by one);
  // take a new list when the args hand one over.
  const [argSessions, setArgSessions] = useState(baseSessionListProps.sessions);
  if (argSessions !== baseSessionListProps.sessions) {
    setArgSessions(baseSessionListProps.sessions);
    setTasks(baseSessionListProps.sessions);
  }
  const [repos, setRepos] = useState<SessionListRepoState[]>(baseSessionListProps.repos);
  const nextSessionIdRef = useRef(1);

  const chatSessions = useMemo(() => sessions.filter((t) => !t.repoFullName), [sessions]);
  const repoSessions = useMemo(() => sessions.filter((t) => Boolean(t.repoFullName)), [sessions]);

  const archiveTask = (sessionId: string) => {
    setTasks((prev) => prev.filter((task) => task.sessionId !== sessionId));
    setSelectedSessionId((prev) => (prev === sessionId ? null : prev));
  };

  const createTask = (repoFullName?: string) => {
    const nextId = nextSessionIdRef.current++;
    const normalizedRepoFullName =
      typeof repoFullName === 'string' ? repoFullName.trim() || undefined : undefined;
    const sessionId = `new-task-${nextId}`;
    setTasks((prev) => [
      {
        sessionId,
        title: normalizedRepoFullName ? `New task in ${normalizedRepoFullName}` : 'New chat task',
        repoFullName: normalizedRepoFullName ?? null,
        branchName: normalizedRepoFullName ? `feat/new-task-${nextId}` : '',
        latestMessageAt: Date.now(),
        addedLines: 0,
        deletedLines: 0,
        isWorking: false,
        hasUnreadMessages: true,
        isOffline: false,
        isWaitingPermission: false,
      },
      ...prev,
    ]);
    setSelectedSessionId(sessionId);
  };

  const toggleRepoCollapsed = (repoFullName: string) => {
    setRepos((prev) =>
      prev.map((repo) =>
        repo.repoFullName === repoFullName ? { ...repo, collapsed: !repo.collapsed } : repo
      )
    );
  };

  const isMobile = useIsMobile();

  // Mirrors LoroAppSidebar: one filter element shared between the first
  // topContent header and LoroSidebar's own slots — gated on the same
  // pinnedItems prop the sidebar sees, not the raw session flags.
  const hasPinnedItems = Boolean(args.pinnedItems?.length);
  const sidebarFilterAction = (
    <SidebarFilterMenu
      organize="workspace"
      scope="my"
      side="right"
      align="start"
      triggerSize="mini"
    />
  );

  const sidebar = (
    <LoroSidebar
      {...args}
      activeNav={activeNav}
      currentWorkspaceId={workspaceId}
      desktopFilterAction={sidebarFilterAction}
      topContent={
        <ProductionLikeTopContent
          chatSessions={chatSessions}
          selectedSessionId={selectedSessionId}
          onSelectSession={setSelectedSessionId}
          onArchiveSession={archiveTask}
          onNew={createTask}
          chatsCollapsed={chatsCollapsed}
          onToggleChatsCollapsed={() => setChatsCollapsed((p) => !p)}
          filterAction={hasPinnedItems ? null : sidebarFilterAction}
          localProjects={localProjects}
          localProjectGroups={localProjectGroups}
          localProjectSessionsByKey={localProjectSessionsByKey}
          expandLocalProjects={expandLocalProjects}
        />
      }
      sessionListProps={{
        // Mirrors LoroAppSidebar: the repo list renders its own section header.
        sectionHeader:
          repos.length > 0 ? (
            <SidebarSectionHeader
              label="Repositories"
              collapsed={githubCollapsed}
              isMobile={isMobile}
              toggleLabel="Toggle"
              onToggleCollapsed={() => setGithubCollapsed((v) => !v)}
            />
          ) : undefined,
        sessions: githubCollapsed ? [] : repoSessions,
        repos: githubCollapsed ? [] : repos,
        selectedSessionId,
        onSelectSession: setSelectedSessionId,
        onToggleRepoCollapsed: toggleRepoCollapsed,
        onArchiveSession: archiveTask,
        onNew: createTask,
        onMoveRepo: (move: SessionListRepoMove) => setRepos(move.nextRepos),
      }}
      onWorkspaceSelected={setWorkspaceId}
      onHomeClicked={() => setActiveNav('home')}
      onArchiveClicked={() => setActiveNav('archive')}
      // Production always mounts the Schedules nav row (`loro-app-sidebar`).
      onSchedulesClicked={() => setActiveNav('schedules')}
    />
  );

  if (isMobile) {
    return (
      <div {...stylex.props(storyLayout.frame)}>
        <div {...stylex.props(storyLayout.frame2)}>{sidebar}</div>
      </div>
    );
  }

  const content =
    storyContent ??
    (fullApp ? (
      <div {...stylex.props(storyLayout.canvas)}>
        <div {...stylex.props(storyLayoutStyles.caption)}>Content</div>
        <div {...stylex.props(storyLayoutStyles.caption2)}>
          This area is intentionally left minimal for the component preview.
        </div>
      </div>
    ) : (
      <div {...stylex.props(storyLayoutStylesStyles.canvas)}>
        <div {...stylex.props(storyLayoutStyles.caption)}>Content</div>
        <div {...stylex.props(storyLayoutStyles.caption2)}>
          This area is intentionally left minimal for the component preview.
        </div>
      </div>
    ));

  if (fullApp) {
    return (
      <div {...stylex.props(storyLayout.row)}>
        {sidebar}
        <WorkspaceCard>
          <main {...stylex.props(storyLayout.element)}>{content}</main>
        </WorkspaceCard>
      </div>
    );
  }

  return (
    <div {...stylex.props(storyLayout.frame3)}>
      <div {...stylex.props(storyLayout.row3)}>
        {sidebar}
        <div {...stylex.props(storyLayout.section)}>{content}</div>
      </div>
    </div>
  );
}

function WithProjectsLayout(args: Parameters<typeof LoroSidebar>[0]) {
  return <WorkspaceSidebarHarness {...args} />;
}

const STRESS_REPOSITORIES = [
  'loro-dev/lody',
  'loro-dev/loro',
  'loro-dev/flock',
  'loro-dev/loro-streams',
  'loro-dev/loro-docs',
  'loro-dev/loro-site',
  'loro-dev/loro-sync',
  'loro-dev/loro-benchmarks',
];

const stressTaskListProps: SessionListProps = {
  selectedSessionId: 'stress-48',
  repos: STRESS_REPOSITORIES.map((repoFullName) => ({ repoFullName, collapsed: false })),
  sessions: Array.from({ length: 180 }, (_, index): SessionListRow => {
    const number = index + 1;
    const repoFullName =
      number <= 24 ? null : STRESS_REPOSITORIES[(number - 25) % STRESS_REPOSITORIES.length];
    const hasPullRequest = repoFullName !== null && number % 3 !== 0;

    return {
      sessionId: `stress-${number}`,
      title: repoFullName
        ? `Improve ${repoFullName.split('/')[1]} session workflow ${number}`
        : `Research conversation ${number}`,
      repoFullName,
      branchName: repoFullName ? `feat/sidebar-load-${number}` : '',
      ...(hasPullRequest
        ? {
            prUrl: `https://github.com/${repoFullName}/pull/${400 + number}`,
            prStatus: number % 11 === 0 ? 'merged' : 'open',
          }
        : {}),
      latestMessageAt: NOW - number * 17 * 60 * 1000,
      addedLines: number % 4 === 0 ? number * 3 : 0,
      deletedLines: number % 5 === 0 ? number * 2 : 0,
      isWorking: number % 29 === 0,
      isWorktree: repoFullName !== null && number % 4 !== 0,
      hasUnreadMessages: number % 13 === 0,
      isOffline: number % 37 === 0,
      isWaitingPermission: false,
      isPinned: number === 3 || number === 48 || number === 96,
    };
  }),
};

export const WithProjects: Story = {
  render: (args) => <WithProjectsLayout {...args} />,
  args: {
    ...Default.args!,
  },
};

export const LongProjectPathTooltip: Story = {
  args: { ...Default.args! },
  render: (args) => (
    <WorkspaceSidebarHarness
      {...args}
      localProjects={demoProjects.map((project) => ({
        ...project,
        rootPath: `/synthetic/${'long-project-directory-segment-'.repeat(12)}${project.name}`,
      }))}
    />
  ),
};

/** 180 conversations across chats and eight worktree repositories for scrolling and density checks. */
export const StressTest: Story = {
  name: 'Stress test (180 sessions)',
  render: (args) => <WithProjectsLayout {...args} />,
  args: {
    ...Default.args!,
    sessionListProps: stressTaskListProps,
  },
};

/** Every session running at once: many working marks sharing one sea down the sidebar. */
export const AllSessionsWorking: Story = {
  name: 'All sessions working',
  render: (args) => <WithProjectsLayout {...args} />,
  args: {
    ...Default.args!,
    sessionListProps: {
      ...demoTaskListProps,
      sessions: demoTaskListProps.sessions.map((session) => ({
        ...session,
        isWorking: true,
        isWaitingPermission: false,
        hasUnreadMessages: false,
      })),
    },
  },
};

const FINISH_EVERY_MS = 1400;

/** Starts every session working, then finishes one at a time, then starts over. */
function SessionsFinishingLayout(args: Parameters<typeof LoroSidebar>[0]) {
  const base = demoTaskListProps.sessions;
  const [finished, setFinished] = useState(0);
  useEffect(() => {
    const id = setInterval(
      () => setFinished((count) => (count > base.length + 1 ? 0 : count + 1)),
      FINISH_EVERY_MS
    );
    return () => clearInterval(id);
  }, [base.length]);
  const sessions = useMemo(
    () =>
      base.map((session, index) => ({
        ...session,
        isWorking: index >= finished,
        isWaitingPermission: false,
        hasUnreadMessages: index < finished,
      })),
    [base, finished]
  );
  return <WithProjectsLayout {...args} sessionListProps={{ ...demoTaskListProps, sessions }} />;
}

/** Sessions finish one by one: each working grid spins and gathers into the unread dot. */
export const SessionsFinishing: Story = {
  name: 'Sessions finishing',
  render: (args) => <SessionsFinishingLayout {...args} />,
  args: { ...Default.args! },
};

const STICKY_STORY_MACHINES: ReadonlyArray<{ machineId: MachineId; name: string }> = [
  { machineId: demoMachineId, name: 'Mac Studio' },
  { machineId: 'machine-remote' as MachineId, name: 'MacBook Pro' },
];

const stickyStoryProjectGroups: WorkspaceLocalProjectGroup[] = STICKY_STORY_MACHINES.map(
  ({ machineId, name }, machineIndex) => ({
    machineId,
    machineName: name,
    label: name,
    projects: Array.from({ length: 4 }, (_, index) => {
      const projectName = `project-${machineIndex + 1}${String.fromCharCode(97 + index)}`;
      return {
        id: `sticky-${machineIndex}-${index}` as LocalProjectId,
        name: projectName,
        rootPath: `/Users/developer/Code/${projectName}`,
        createdAtMs: NOW - index * 24 * 60 * 60 * 1000,
      };
    }),
  })
);

const stickyStoryProjectSessions: MachineProjectSessions = Object.fromEntries(
  stickyStoryProjectGroups.flatMap((group) =>
    group.projects.map((project) => [
      `${group.machineId}:${project.id}`,
      Array.from({ length: 5 }, (_, index): SessionMeta => ({
        id: `${project.id}-session-${index + 1}` as SessionId,
        machineId: group.machineId,
        createdAt: new Date(NOW - (index + 1) * 60 * 60 * 1000).toISOString(),
        userId: 'user-demo',
        cliType: 'builtin',
        agentType: 'claude',
        title: `${project.name}: conversation ${index + 1}`,
        lastMessageAt: NOW - (index + 1) * 60 * 60 * 1000,
      })),
    ])
  )
);

/**
 * Scroll the sidebar: the header of the section owning the topmost visible row
 * stays pinned at the top (machines, Chats, Repositories) with its current
 * project folder or repository pinned below it, and the next section's header
 * pushes it out when that section reaches the top.
 */
export const StickySectionHeaders: Story = {
  name: 'Sticky section headers',
  render: (args) => (
    <WorkspaceSidebarHarness
      {...args}
      localProjectGroups={stickyStoryProjectGroups}
      localProjectSessionsByKey={stickyStoryProjectSessions}
      expandLocalProjects
    />
  ),
  args: {
    ...Default.args!,
    sessionListProps: stressTaskListProps,
  },
};

export const StickySectionHeadersWithUpdateBanner: Story = {
  name: 'Sticky section headers with update banner',
  render: (args) => (
    <WorkspaceSidebarHarness
      {...args}
      localProjectGroups={stickyStoryProjectGroups}
      localProjectSessionsByKey={stickyStoryProjectSessions}
      expandLocalProjects
      bottomFloatingContent={
        <SidebarUpdateBanner
          stage="downloaded"
          version="0.120.0-nightly.4"
          isRestarting={false}
          onViewChangelog={() => {}}
          onRestart={() => {}}
          onLater={() => {}}
        />
      }
    />
  ),
  args: {
    ...Default.args!,
    sessionListProps: stressTaskListProps,
  },
};

function StickyPinnedSectionsStory(args: StoryLayoutProps) {
  const [collapsedSectionIds, setCollapsedSectionIds] = useState<Record<string, boolean>>({});
  const makePinned = (id: string, title: string, minutesAgo: number): SidebarUpdatedItem => ({
    id,
    kind: 'github',
    title,
    sectionLabel: 'LodyAI/Lody',
    subtitle: 'LodyAI/Lody',
    latestMessageAt: new Date(NOW - minutesAgo * 60_000),
    isPinned: true,
  });
  const pinnedSections = [
    { id: null, name: 'Pinned', items: [] },
    {
      id: 'sec-scheduled',
      name: 'Scheduled Tasks',
      items: [
        makePinned('pin-sched-1', 'Daily release monitor', 5),
        makePinned('pin-sched-2', 'Nightly E2E summary', 12),
      ],
    },
    {
      id: 'sec-ops',
      name: 'Lody Ops',
      items: [
        makePinned('pin-ops-1', 'Cluster health review', 18),
        makePinned('pin-ops-2', 'Daemon reconnect audit', 24),
      ],
    },
    {
      id: 'sec-leon',
      name: 'leon7hao',
      items: [
        makePinned('pin-leon-1', 'Lody SEO Topic Map', 30),
        makePinned('pin-leon-2', 'Desktop sidebar polish', 35),
      ],
    },
  ];
  return (
    <StoryLayout
      {...args}
      organizeMode="status"
      pinnedSections={pinnedSections}
      collapsedPinSectionIds={collapsedSectionIds}
      onTogglePinSection={(sectionId) =>
        setCollapsedSectionIds((prev) => ({ ...prev, [sectionId]: !prev[sectionId] }))
      }
    />
  );
}

export const StickyPinnedSections: Story = {
  name: 'Sticky custom pinned sections',
  render: (args) => <StickyPinnedSectionsStory {...args} />,
  args: {
    ...StatusMode.args!,
  },
};

const themeStyles = stylex.create({
  glyph: { maxWidth: '867px' },
  glyph2: { height: '100%', padding: 'calc(var(--spacing) * 4)' },
});
