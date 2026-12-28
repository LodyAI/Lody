import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Meta, StoryObj } from '@storybook/react';
import { MessageSquare, MessageSquarePlus, X } from 'lucide-react';
import {
  buildPrOverviewRepoOptions,
  buildSessionPullRequestIndex,
  mergeRemotePullRequests,
  remoteRepoKey,
  type MachineId,
  type PrOverviewFilter,
  type PrOverviewGroupMode,
  type PrOverviewItem,
  type PrOverviewSortMode,
  type RemotePullRequestSummary,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { setSidebarNavItemVisibility, type CustomizableSidebarNavItem } from '@/atoms/settings';
import { PrOverviewContent, type PrOverviewRemoteStatus } from '@/components/prs/pr-overview-view';
import { PrTabView, type PrTabViewData } from '@/components/sessions/pr-tab-view';
import { LoroSidebar } from '@/components/loro-sidebar';
import type { SessionListProps } from '@/components/session-list';

const NOW_MS = Date.parse('2026-12-23T12:00:00Z');

const LODY_REPO_KEY = remoteRepoKey({
  provider: 'github',
  baseUrl: 'https://github.com',
  repoPath: 'LodyAI/Lody',
});

const ACP_REPO_KEY = remoteRepoKey({
  provider: 'github',
  baseUrl: 'https://github.com',
  repoPath: 'LodyAI/acp-extension-core',
});

function makeSession(overrides: Omit<Partial<SessionMeta>, 'id'> & { id: string }): SessionMeta {
  const { id, ...rest } = overrides;
  return {
    title: rest.title ?? `Session ${id}`,
    userId: rest.userId ?? 'user-1',
    machineId: rest.machineId ?? ('machine-1' as MachineId),
    cliType: rest.cliType ?? 'builtin',
    agentType: rest.agentType ?? 'claude',
    createdAt: rest.createdAt ?? new Date(NOW_MS - 6 * 3_600_000).toISOString(),
    lastMessageAt: rest.lastMessageAt ?? NOW_MS - 1_800_000,
    ...rest,
    id: id as SessionId,
  };
}

const DEMO_SESSIONS: SessionMeta[] = [
  makeSession({
    id: 'sess-ci-1',
    title: 'Fix flaky Electron preload bridge test',
    branchName: 'fix/preload-bridge-race',
    lastMessageAt: NOW_MS - 15 * 60_000,
    pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/4934', status: 'open' }],
    pullRequestState: {
      'https://github.com/LodyAI/Lody/pull/4934': {
        s: 'f',
        m: 'd',
        t: Math.floor((NOW_MS - 12 * 60_000) / 1000),
      },
    },
  }),
  makeSession({
    id: 'sess-ci-2',
    title: 'Rebase preload bridge onto main',
    branchName: 'fix/preload-bridge-race',
    settledAt: NOW_MS - 45 * 60_000,
    lastMessageAt: NOW_MS - 50 * 60_000,
    pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/4934', status: 'open' }],
  }),
  makeSession({
    id: 'sess-settled-1',
    title: 'Add PR overview page & repo filter',
    branchName: 'feat/pr-overview',
    settledAt: NOW_MS - 2 * 3_600_000,
    lastMessageAt: NOW_MS - 2.2 * 3_600_000,
    pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/4931', status: 'open' }],
    pullRequestState: {
      'https://github.com/LodyAI/Lody/pull/4931': {
        s: 's',
        m: 'c',
        t: Math.floor((NOW_MS - 90 * 60_000) / 1000),
      },
    },
  }),
  makeSession({
    id: 'sess-archived-unmerged',
    title: 'Tune workspace streams reconnect backoff',
    branchName: 'perf/streams-backoff',
    isArchived: true,
    lastMessageAt: NOW_MS - 28 * 3_600_000,
    pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/4918', status: 'open' }],
    pullRequestState: {
      'https://github.com/LodyAI/Lody/pull/4918': {
        s: 's',
        m: 'h',
        t: Math.floor((NOW_MS - 26 * 3_600_000) / 1000),
      },
    },
  }),
  makeSession({
    id: 'sess-running',
    title: 'Streamline E2EE key rotation handoff',
    branchName: 'feat/e2ee-key-handoff',
    status: { type: 'running' },
    lastRunningSeen: NOW_MS - 15_000,
    lastMessageAt: NOW_MS - 60_000,
    pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/4935', status: 'open' }],
    pullRequestState: {
      'https://github.com/LodyAI/Lody/pull/4935': {
        s: 'p',
        m: 'b',
        t: Math.floor((NOW_MS - 30_000) / 1000),
      },
    },
  }),
  makeSession({
    id: 'sess-merged-active',
    title: 'Show average output TPS in turn details',
    branchName: 'feat/turn-details-tps',
    lastMessageAt: NOW_MS - 3 * 24 * 3_600_000,
    pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/4929', status: 'merged' }],
  }),
  makeSession({
    id: 'sess-acp-settled',
    title: 'Add git-host list-mrs protocol capability',
    branchName: 'feat/git-host-v3',
    settledAt: NOW_MS - 4 * 24 * 3_600_000,
    lastMessageAt: NOW_MS - 4 * 24 * 3_600_000,
    pullRequests: [
      { url: 'https://github.com/LodyAI/acp-extension-core/pull/88', status: 'draft' },
    ],
  }),
  makeSession({
    id: 'sess-gitlab',
    title: 'Migrate billing webhook verification to Ed25519',
    branchName: 'sec/webhook-ed25519',
    settledAt: NOW_MS - 12 * 24 * 3_600_000,
    lastMessageAt: NOW_MS - 12 * 24 * 3_600_000,
    project: {
      kind: 'gitlab',
      branch: 'sec/webhook-ed25519',
      remoteRepo: {
        provider: 'gitlab',
        baseUrl: 'https://git.corp.example/platform',
        repoPath: 'payments/core-api',
      },
    },
    pullRequests: [
      {
        url: 'https://git.corp.example/platform/payments/core-api/-/merge_requests/142',
        status: 'open',
      },
    ],
  }),
];

const DEMO_REMOTE_PRS: RemotePullRequestSummary[] = [
  {
    key: 'https://github.com/lodyai/lody/pull/4934',
    provider: 'github',
    baseUrl: 'https://github.com',
    repoFullName: 'LodyAI/Lody',
    repoKey: LODY_REPO_KEY,
    number: 4934,
    url: 'https://github.com/LodyAI/Lody/pull/4934',
    title: 'fix(electron): serialize preload bridge teardown before reload',
    status: 'open',
    displayStatus: 'open',
    authorLogin: 'Lampese',
    headRefName: 'fix/preload-bridge-race',
    baseRefName: 'main',
    updatedAtMs: NOW_MS - 12 * 60_000,
    ci: 'f',
    merge: 'd',
    reviewDecision: 'CHANGES_REQUESTED',
    commentCount: 5,
    additions: 84,
    deletions: 31,
  },
  {
    key: 'https://github.com/lodyai/lody/pull/4931',
    provider: 'github',
    baseUrl: 'https://github.com',
    repoFullName: 'LodyAI/Lody',
    repoKey: LODY_REPO_KEY,
    number: 4931,
    url: 'https://github.com/LodyAI/Lody/pull/4931',
    title: 'feat(components): add Pull Requests overview page with session links',
    status: 'open',
    displayStatus: 'open',
    authorLogin: 'Lampese',
    headRefName: 'feat/pr-overview',
    baseRefName: 'main',
    updatedAtMs: NOW_MS - 85 * 60_000,
    ci: 's',
    merge: 'c',
    reviewDecision: 'APPROVED',
    commentCount: 2,
    additions: 612,
    deletions: 18,
  },
  {
    key: 'https://github.com/lodyai/lody/pull/4918',
    provider: 'github',
    baseUrl: 'https://github.com',
    repoFullName: 'LodyAI/Lody',
    repoKey: LODY_REPO_KEY,
    number: 4918,
    url: 'https://github.com/LodyAI/Lody/pull/4918',
    title: 'perf(streams): add jittered reconnect backoff for cold workspaces',
    status: 'open',
    displayStatus: 'open',
    authorLogin: 'zxch3n',
    headRefName: 'perf/streams-backoff',
    baseRefName: 'main',
    updatedAtMs: NOW_MS - 26 * 3_600_000,
    ci: 's',
    merge: 'h',
    reviewDecision: 'REVIEW_REQUIRED',
    additions: 45,
    deletions: 12,
  },
  {
    key: 'https://github.com/lodyai/lody/pull/4935',
    provider: 'github',
    baseUrl: 'https://github.com',
    repoFullName: 'LodyAI/Lody',
    repoKey: LODY_REPO_KEY,
    number: 4935,
    url: 'https://github.com/LodyAI/Lody/pull/4935',
    title: 'feat(e2ee): streamline key rotation handoff across paired devices',
    status: 'open',
    displayStatus: 'open',
    authorLogin: 'Leeeon233',
    headRefName: 'feat/e2ee-key-handoff',
    baseRefName: 'main',
    updatedAtMs: NOW_MS - 30_000,
    ci: 'p',
    merge: 'b',
    reviewDecision: 'REVIEW_REQUIRED',
    additions: 229,
    deletions: 64,
  },
  {
    key: 'https://github.com/lodyai/lody/pull/4936',
    provider: 'github',
    baseUrl: 'https://github.com',
    repoFullName: 'LodyAI/Lody',
    repoKey: LODY_REPO_KEY,
    number: 4936,
    url: 'https://github.com/LodyAI/Lody/pull/4936',
    title: 'chore(deps): bump vitest to 5.0.3 across root workspace',
    status: 'open',
    displayStatus: 'queued',
    authorLogin: 'wibus-wee',
    headRefName: 'chore/bump-vitest',
    baseRefName: 'main',
    updatedAtMs: NOW_MS - 25 * 60_000,
    ci: 's',
    merge: 'q',
    reviewDecision: 'APPROVED',
    additions: 14,
    deletions: 14,
  },
  {
    key: 'https://github.com/lodyai/lody/pull/4929',
    provider: 'github',
    baseUrl: 'https://github.com',
    repoFullName: 'LodyAI/Lody',
    repoKey: LODY_REPO_KEY,
    number: 4929,
    url: 'https://github.com/LodyAI/Lody/pull/4929',
    title: 'feat(components): show average output TPS in turn details popover',
    status: 'merged',
    displayStatus: 'merged',
    authorLogin: 'Lampese',
    headRefName: 'feat/turn-details-tps',
    baseRefName: 'main',
    updatedAtMs: NOW_MS - 3 * 24 * 3_600_000,
    ci: 's',
    merge: 'c',
    reviewDecision: 'APPROVED',
    additions: 132,
    deletions: 6,
  },
  {
    key: 'https://github.com/lodyai/acp-extension-core/pull/88',
    provider: 'github',
    baseUrl: 'https://github.com',
    repoFullName: 'LodyAI/acp-extension-core',
    repoKey: ACP_REPO_KEY,
    number: 88,
    url: 'https://github.com/LodyAI/acp-extension-core/pull/88',
    title: 'feat(protocol): declare git-host read-only list_mrs capability',
    status: 'draft',
    displayStatus: 'draft',
    authorLogin: 'Lampese',
    headRefName: 'feat/git-host-v3',
    baseRefName: 'main',
    updatedAtMs: NOW_MS - 4 * 24 * 3_600_000,
    ci: 's',
    merge: null,
    additions: 96,
    deletions: 4,
  },
];

function buildFixturePrTabData(item: PrOverviewItem): PrTabViewData {
  const login = item.authorLogin ?? 'maintainer';
  return {
    pullRequest: {
      number: item.number,
      nodeId: `PR_story_${item.number}`,
      title: item.title,
      body:
        '### Summary\n\n' +
        '- Streamlines Pull Requests overview into recency groups with a single Filter menu\n' +
        '- Opens PR details inline in a resizable split pane without leaving the list\n',
      state: item.displayStatus === 'merged' || item.displayStatus === 'closed' ? 'closed' : 'open',
      merged: item.displayStatus === 'merged',
      draft: item.displayStatus === 'draft',
      htmlUrl: item.url,
      baseRef: item.baseRefName ?? 'main',
      baseSha: 'base0000000000',
      headRef: item.headRefName ?? `pr/${item.number}`,
      headSha: 'head0000000000',
      user: {
        login,
        id: item.number,
        avatarUrl: `https://github.com/${login}.png?size=64`,
        htmlUrl: `https://github.com/${login}`,
      },
      createdAt: new Date(item.updatedAtMs - 3_600_000).toISOString(),
      updatedAt: new Date(item.updatedAtMs).toISOString(),
      mergedAt: item.displayStatus === 'merged' ? new Date(item.updatedAtMs).toISOString() : null,
      closedAt:
        item.displayStatus === 'closed' || item.displayStatus === 'merged'
          ? new Date(item.updatedAtMs).toISOString()
          : null,
      additions: item.additions ?? 120,
      deletions: item.deletions ?? 24,
      changedFiles: 6,
      commits: 3,
      mergeable: item.merge !== 'd',
      mergeableState: item.merge === 'd' ? 'dirty' : 'clean',
    },
    reviewThreads: [],
    reviews: [],
    issueComments: [],
    checkRuns: {
      status: item.ci === 'p' ? 'in_progress' : 'completed',
      conclusion: item.ci === 'f' ? 'failure' : item.ci === 'p' ? null : 'success',
      total: 2,
      runs: [
        {
          id: 1,
          name: 'Typecheck & unit tests',
          appName: 'GitHub Actions',
          status: 'completed',
          conclusion: item.ci === 'f' ? 'failure' : 'success',
          htmlUrl: item.url,
          startedAt: new Date(item.updatedAtMs - 120_000).toISOString(),
          completedAt: new Date(item.updatedAtMs - 60_000).toISOString(),
        },
        {
          id: 2,
          name: 'Build & Storybook check',
          appName: 'GitHub Actions',
          status: item.ci === 'p' ? 'in_progress' : 'completed',
          conclusion: item.ci === 'p' ? null : 'success',
          htmlUrl: item.url,
          startedAt: new Date(item.updatedAtMs - 90_000).toISOString(),
          completedAt: item.ci === 'p' ? null : new Date(item.updatedAtMs - 30_000).toISOString(),
        },
      ],
    },
  };
}

type HarnessProps = {
  mode: 'hosted' | 'zero-auth' | 'empty';
  initialFilter?: Partial<PrOverviewFilter>;
  initialSelectedPrKey?: string | null;
  withSidebar?: boolean;
};

const SIDEBAR_DEMO_SESSION_LIST: SessionListProps = {
  repos: [
    { repoFullName: 'LodyAI/Lody', collapsed: false },
    { repoFullName: 'LodyAI/acp-extension-core', collapsed: false },
  ],
  sessions: [
    {
      sessionId: 'sess-running',
      title: 'Streamline E2EE key rotation handoff',
      repoFullName: 'LodyAI/Lody',
      branchName: 'feat/e2ee-key-handoff',
      latestMessageAt: NOW_MS - 60_000,
      addedLines: 229,
      deletedLines: 64,
      isWorking: true,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'sess-ci-1',
      title: 'Fix flaky Electron preload bridge test',
      repoFullName: 'LodyAI/Lody',
      branchName: 'fix/preload-bridge-race',
      latestMessageAt: NOW_MS - 15 * 60_000,
      addedLines: 84,
      deletedLines: 31,
      isWorking: false,
      hasUnreadMessages: true,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'sess-settled-1',
      title: 'Add PR overview page & repo filter',
      repoFullName: 'LodyAI/Lody',
      branchName: 'feat/pr-overview',
      latestMessageAt: NOW_MS - 2 * 3_600_000,
      addedLines: 612,
      deletedLines: 18,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
    {
      sessionId: 'sess-acp-settled',
      title: 'Add git-host list-mrs protocol capability',
      repoFullName: 'LodyAI/acp-extension-core',
      branchName: 'feat/git-host-v3',
      latestMessageAt: NOW_MS - 4 * 3_600_000,
      addedLines: 96,
      deletedLines: 4,
      isWorking: false,
      hasUnreadMessages: false,
      isOffline: false,
      isWaitingPermission: false,
    },
  ],
};

function PrOverviewStoryHarness({
  mode,
  initialFilter,
  initialSelectedPrKey = null,
  withSidebar = false,
}: HarnessProps) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState<PrOverviewFilter>({
    repoKey: null,
    state: 'open',
    linkedOnly: false,
    attention: 'all',
    query: '',
    ...initialFilter,
  });
  const [groupMode, setGroupMode] = useState<PrOverviewGroupMode>('time');
  const [sortMode, setSortMode] = useState<PrOverviewSortMode>('updated');
  const [selectedPrKey, setSelectedPrKey] = useState<string | null>(initialSelectedPrKey);
  const [hiddenNavItems, setHiddenNavItems] = useState<CustomizableSidebarNavItem[]>([]);

  const items = useMemo(() => {
    if (mode === 'empty') return [];
    const sessionItems = buildSessionPullRequestIndex({
      sessions: DEMO_SESSIONS,
      nowMs: NOW_MS,
      liveSessionStatuses: new Map([['sess-running', { type: 'running' }]]),
    });
    if (mode === 'zero-auth') return sessionItems;
    return mergeRemotePullRequests(sessionItems, DEMO_REMOTE_PRS);
  }, [mode]);

  const repoOptions = useMemo(() => buildPrOverviewRepoOptions(items), [items]);

  const remoteStatus: PrOverviewRemoteStatus =
    mode === 'hosted'
      ? {
          hasHostedGitHub: true,
          hasAnyRemoteAccess: true,
          isFetching: false,
          lastUpdatedAtMs: NOW_MS - 45_000,
          error: null,
        }
      : {
          hasHostedGitHub: false,
          hasAnyRemoteAccess: false,
          canRefresh: false,
          isFetching: false,
          lastUpdatedAtMs: null,
          error: null,
        };

  const pageContent = (
    <PrOverviewContent
      items={items}
      repoOptions={repoOptions}
      filter={filter}
      groupMode={groupMode}
      sortMode={sortMode}
      remoteStatus={remoteStatus}
      selectedPrKey={selectedPrKey}
      nowMs={NOW_MS}
      onFilterChange={(patch) => setFilter((prev) => ({ ...prev, ...patch }))}
      onGroupModeChange={setGroupMode}
      onSortModeChange={setSortMode}
      onRefresh={() => {}}
      onSelectPr={(item) => setSelectedPrKey(item.key)}
      onCloseDetail={() => setSelectedPrKey(null)}
      onOpenSession={() => {}}
      onArchiveActiveSessions={() => {}}
      onOpenGitHubSettings={mode === 'zero-auth' ? () => {} : undefined}
      renderDetailPanel={(item) => (
        <PrTabView
          provider={item.provider}
          baseUrl={item.provider === 'gitlab' ? item.baseUrl : undefined}
          repoFullName={item.repoFullName}
          prNumber={item.number}
          state="ready"
          data={buildFixturePrTabData(item)}
          leadingSlot={
            <Button
              type="button"
              variant="ghost"
              size="small"
              icon
              aria-label="Close pull request details"
              onClick={() => setSelectedPrKey(null)}
            >
              <X size={16} />
            </Button>
          }
          headerActionsSlot={
            item.primarySession ? (
              <Button type="button" variant="secondary" size="small">
                <MessageSquare size={14} />
                {t('prs.row.openLinkedSession', 'Open conversation')}
              </Button>
            ) : (
              <Button type="button" variant="secondary" size="small">
                <MessageSquarePlus size={14} />
                {t('prs.row.startConversation', 'Start conversation')}
              </Button>
            )
          }
          onRefresh={() => {}}
        />
      )}
    />
  );

  if (withSidebar) {
    return (
      <div style={{ display: 'flex', height: '100vh', width: '100%', overflow: 'hidden' }}>
        <LoroSidebar
          workspaceName="LodyAI"
          userEmail="dev@lody.ai"
          labels={{
            home: t('sidebar.home', 'New chat'),
            schedules: t('schedules.title', 'Schedules'),
          }}
          workspaces={[
            { id: 'ws-1', name: 'LodyAI', planTier: 'plus', memberCount: 4 },
            { id: 'ws-2', name: 'Personal' },
          ]}
          currentWorkspaceId="ws-1"
          activeNav="prs"
          defaultWidth={260}
          sessionListProps={SIDEBAR_DEMO_SESSION_LIST}
          hiddenNavItems={hiddenNavItems}
          onHideNavItem={(item) =>
            setHiddenNavItems((prev) => setSidebarNavItemVisibility(prev, item, false))
          }
          onCustomizeSidebarNav={() => setHiddenNavItems([])}
          onHomeClicked={() => {}}
          onTodayClicked={() => {}}
          onPullRequestsClicked={() => {}}
          onSchedulesClicked={() => {}}
          onArchiveClicked={() => {}}
          onSettingsClicked={() => {}}
        />
        <div style={{ flex: 1, minWidth: 0, height: '100%' }}>{pageContent}</div>
      </div>
    );
  }

  return <div style={{ height: '100vh', width: '100%' }}>{pageContent}</div>;
}

const meta = {
  title: 'Workspace/PullRequestsOverview',
  component: PrOverviewStoryHarness,
  parameters: {
    layout: 'fullscreen',
  },
} satisfies Meta<typeof PrOverviewStoryHarness>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: {
    mode: 'hosted',
  },
};

export const SplitDetailOpen: Story = {
  args: {
    mode: 'hosted',
    initialSelectedPrKey: 'https://github.com/lodyai/lody/pull/4934',
  },
};

export const WithSidebarShell: Story = {
  args: {
    mode: 'hosted',
    withSidebar: true,
    initialSelectedPrKey: 'https://github.com/lodyai/lody/pull/4931',
  },
};

export const SettledUnmergedFocus: Story = {
  args: {
    mode: 'hosted',
    initialFilter: {
      attention: 'settled_unmerged',
    },
  },
};

export const ZeroAuthFallback: Story = {
  args: {
    mode: 'zero-auth',
  },
};

export const AllStatesWithMergedCleanup: Story = {
  args: {
    mode: 'hosted',
    initialFilter: {
      state: 'all',
    },
  },
};

export const Empty: Story = {
  args: {
    mode: 'empty',
  },
};
