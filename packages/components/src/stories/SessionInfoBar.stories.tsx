import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { useLayoutEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { fn, userEvent, within } from 'storybook/test';
import { useTranslation } from 'react-i18next';
import {
  getServerNow,
  SESSION_GOAL_COMMANDS,
  type GitHubMergeMethod,
  type PendingScheduledTask,
  type SessionGoalCommand,
  type SessionGoalMessage,
  type SessionPullRequestMeta,
  type SessionMeta,
  type SessionPullRequestCiState,
} from '@lody/shared';
import { getSessionGitHubState } from '@/lib/session-github-state';
import {
  linkedPullRequestsMeta,
  useStoryPullRequestLinks,
} from './SessionPullRequestLinks.stories';
import {
  resolveSessionInfoBarGitHubActionIds,
  type SessionInfoBarAutoDeliveryState,
} from '@/components/sessions/session-info-action-state';
import { SessionInfoBar, type SessionInfoBarProps } from '@/components/sessions/session-info-bar';
import type { SessionAssociatedSchedule } from '@/components/sessions/session-associated-schedules';
import type { SessionMachineInfo } from '@/components/sessions/session-machine-info';
import type { ContextChipAction, PrCiRun } from '@/components/sessions/session-info-chips';
import type { SessionStatusStripState } from '@/components/sessions/session-status-strip';
const storyLayoutStyles = stylex.create({
  frame: {
    height: 'calc(var(--spacing) * 14)',
    borderRadius: 'var(--radius-lg)',
    borderStyle: 'solid',
    borderWidth: '1px',
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 60%, transparent)',
    backgroundColor: 'color-mix(in oklab, hsl(var(--muted) / 1) 30%, transparent)',
    paddingInline: 'calc(var(--spacing) * 3)',
    paddingBlock: 'calc(var(--spacing) * 2)',
    fontSize: 'var(--text-xs)',
    lineHeight: 'var(--text-xs--line-height)',
    color: 'hsl(var(--muted-foreground) / 1)',
  },
  canvas: {
    borderRadius: 'var(--radius-md)',
    borderStyle: 'solid',
    borderWidth: '1px',
    borderColor: 'hsl(var(--border) / 1)',
    paddingInline: 'calc(var(--spacing) * 2)',
    paddingBlock: 'calc(var(--spacing) * 1)',
    fontSize: 'var(--text-xs)',
    lineHeight: 'var(--text-xs--line-height)',
  },
});

const storyLayout = stylex.create({
  stack: {
    display: 'flex',
    'max-width': '100%',
    'flex-direction': 'column',
  },
  frame: {
    height: 'calc(var(--spacing) * 72)',
  },
  stack2: {
    display: 'flex',
    width: '760px',
    'max-width': '100%',
    'flex-direction': 'column',
    gap: 'calc(var(--spacing) * 3)',
  },
  row: {
    display: 'flex',
    gap: 'calc(var(--spacing) * 2)',
  },
  frame2: {
    height: 'calc(var(--spacing) * 56)',
  },
});

const openPr: SessionPullRequestMeta = {
  url: 'https://github.com/loro-dev/lody/pull/2857',
  status: 'open',
} as SessionPullRequestMeta;

const draftPr: SessionPullRequestMeta = {
  url: 'https://github.com/loro-dev/lody/pull/2857',
  status: 'draft',
} as SessionPullRequestMeta;

const mergedPr: SessionPullRequestMeta = {
  url: 'https://github.com/loro-dev/lody/pull/12345',
  status: 'merged',
} as SessionPullRequestMeta;

const LONG_PROJECT =
  'some-organization-with-a-really-long-name/incredibly-long-repository-name-that-should-truncate-gracefully';
const LONG_BRANCH =
  'feat/extremely-long-branch-name-describing-the-whole-feature-in-detail-with-ticket-id-LODY-12345';

const makeGoal = (overrides: Partial<SessionGoalMessage> = {}): SessionGoalMessage => ({
  type: 'goal',
  threadId: 'thread-1',
  objective:
    'Ship the presence-based machine online status end to end: migrate every lastSeen call site, fix the CLI machine list, and land the session info bar.',
  status: 'active',
  ...overrides,
});

const LONG_OBJECTIVE = `Refactor the whole session info surface:
1. merge status, goal and scheduled tasks into one always-visible row above the composer;
2. keep the message queue as its own direct-manipulation surface;
3. make every chip peek on appearance so the user notices new ambient info without a modal;
4. cover the entire matrix in Storybook, including this absurdly long multi-line objective that must scroll inside the popover instead of blowing it up.`;

const makeWakeup = (inMs: number, summary?: string): PendingScheduledTask => ({
  id: `wakeup-${inMs}`,
  kind: 'wakeup',
  createdAtMs: getServerNow(),
  scheduledForMs: getServerNow() + inMs,
  summary: summary ?? 'Check whether the CI run finished and report back.',
});

const makeCron = (
  humanSchedule: string,
  recurring: boolean,
  summary?: string
): PendingScheduledTask => ({
  id: `cron-${humanSchedule}`,
  kind: 'cron',
  createdAtMs: getServerNow(),
  humanSchedule,
  recurring,
  summary: summary ?? 'Summarize new GitHub notifications every morning.',
  timeZone: 'Asia/Shanghai',
});

const CI_PASSING: PrCiRun[] = [
  { name: 'check', status: 'success', durationMs: 62_000, url: 'https://example.com' },
  { name: 'build', status: 'success', durationMs: 4 * 60_000, url: 'https://example.com' },
  { name: 'unit-tests', status: 'success', durationMs: 8 * 60_000, url: 'https://example.com' },
  { name: 'e2e', status: 'success', durationMs: 14 * 60_000, url: 'https://example.com' },
];

const CI_FAILING: PrCiRun[] = [
  { name: 'check', status: 'success', durationMs: 55_000, url: 'https://example.com' },
  { name: 'lint', status: 'failure', durationMs: 30_000, url: 'https://example.com' },
  { name: 'build', status: 'success', durationMs: 3 * 60_000, url: 'https://example.com' },
  { name: 'e2e', status: 'failure', durationMs: 11 * 60_000, url: 'https://example.com' },
  { name: 'deploy-preview', status: 'skipped' },
];

const CI_RUNNING: PrCiRun[] = [
  { name: 'check', status: 'success', durationMs: 58_000, url: 'https://example.com' },
  { name: 'build', status: 'success', durationMs: 3 * 60_000, url: 'https://example.com' },
  { name: 'unit-tests', status: 'running', url: 'https://example.com' },
  { name: 'e2e', status: 'queued' },
  { name: 'deploy-preview', status: 'queued' },
];

function StoryHarness({
  status = null,
  machine,
  compactMachineInfo = false,
  privateAccessStatus,
  goal = null,
  goalPending = null,
  scheduledTasks,
  associatedSchedules,
  prCiRuns,
  prCiState,
  projectName = 'loro-dev/lody',
  branch = 'feat/presence-machine-online-session-status',
  workspaceLocation = null,
  pr = openPr,
  prHistory,
  prLinks,
  diffStat = { add: 128, del: 42 },
  width = 760,
  initialStage,
  withPreview = false,
  simulatorPreview,
  actionLabels,
  mergeAction = false,
  autoDelivery,
  syncing = false,
}: {
  status?: SessionStatusStripState | null;
  machine?: SessionMachineInfo;
  compactMachineInfo?: boolean;
  privateAccessStatus?: SessionInfoBarProps['privateAccessStatus'];
  goal?: SessionGoalMessage | null;
  goalPending?: SessionGoalCommand | null;
  scheduledTasks?: PendingScheduledTask[];
  associatedSchedules?: SessionAssociatedSchedule[];
  prCiRuns?: PrCiRun[];
  prCiState?: SessionPullRequestCiState | null;
  projectName?: string | null;
  branch?: string | null;
  workspaceLocation?: {
    kind: 'worktree' | 'folder' | 'github-worktree';
    path?: string | null;
  } | null;
  pr?: SessionPullRequestMeta | null;
  prHistory?: SessionInfoBarProps['prHistory'];
  prLinks?: SessionInfoBarProps['prLinks'];
  diffStat?: SessionInfoBarProps['diffStat'];
  width?: number;
  initialStage?: 'status' | 'goal' | 'schedule' | 'context';
  withPreview?: boolean;
  simulatorPreview?: 'ios' | 'android' | 'both';
  actionLabels?: string[];
  mergeAction?: boolean;
  /** Auto delivery entry inside the right-side More menu. */
  autoDelivery?: SessionInfoBarAutoDeliveryState;
  syncing?: boolean;
}) {
  const [currentGoal, setCurrentGoal] = useState(goal);
  const [autoDeliveryOn, setAutoDeliveryOn] = useState(autoDelivery?.active ?? false);
  const [mergeMethod, setMergeMethod] = useState<GitHubMergeMethod>('merge');
  // Priority order, highest first: `mergeAction` appends the merge control after
  // any labelled actions, so a story can show it BOTH as the leading split button
  // and demoted into the chevron behind a higher-priority Commit & Push.
  const actions: ContextChipAction[] = [
    ...(actionLabels ?? []).map((label) => ({
      id: label.toLowerCase().replaceAll(' ', '-'),
      label,
      onClick: fn(),
    })),
    ...(mergeAction
      ? [
          {
            kind: 'merge' as const,
            id: 'merge' as const,
            method: mergeMethod,
            onMerge: fn(),
            onSelectMethod: setMergeMethod,
          },
        ]
      : []),
  ];
  const contextActions = actions.length > 0 ? actions : undefined;
  return (
    <div {...stylex.props(storyLayout.stack)} style={{ width }}>
      {/* Room above the bar so chip popovers (side=top) stay visible. */}
      <div {...stylex.props(storyLayout.frame)} />
      <SessionInfoBar
        status={status}
        machine={machine}
        compactMachineInfo={compactMachineInfo}
        privateAccessStatus={privateAccessStatus}
        goal={currentGoal}
        goalCommands={SESSION_GOAL_COMMANDS}
        goalPendingCommand={goalPending}
        onGoalCommand={fn()}
        onGoalDismiss={() => setCurrentGoal(null)}
        scheduledTasks={scheduledTasks}
        associatedSchedules={associatedSchedules}
        prCiRuns={prCiRuns}
        prCiState={prCiState}
        onOpenPrCiRun={fn()}
        initialStage={initialStage}
        projectName={projectName}
        branch={branch}
        workspaceLocation={workspaceLocation}
        pr={pr}
        onOpenPr={fn()}
        prHistory={prHistory}
        prLinks={prLinks}
        onOpenHistoryPr={fn()}
        contextActions={contextActions}
        autoDeliveryAction={
          autoDelivery
            ? !autoDelivery.available
              ? { active: autoDeliveryOn, disabledReason: autoDelivery.disabledReason }
              : autoDeliveryOn
                ? { active: true, onOpen: () => setAutoDeliveryOn(false) }
                : {
                    active: false,
                    hasOpenPr: Boolean(pr && pr.status !== 'merged' && pr.status !== 'closed'),
                    onOpen: () => setAutoDeliveryOn(true),
                  }
            : undefined
        }
        onOpenAllChanges={fn()}
        onOpenBrowser={withPreview ? fn() : undefined}
        onOpenIosSimulator={
          simulatorPreview === 'ios' || simulatorPreview === 'both' ? fn() : undefined
        }
        onOpenAndroidEmulator={
          simulatorPreview === 'android' || simulatorPreview === 'both' ? fn() : undefined
        }
        diffStat={diffStat}
        syncing={syncing}
      />
      <div {...stylex.props(storyLayoutStyles.frame)}>(composer placeholder)</div>
    </div>
  );
}

const meta = {
  title: 'Sessions/SessionInfoBar',
  component: StoryHarness,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
} satisfies Meta<typeof StoryHarness>;

export default meta;
type Story = StoryObj<typeof meta>;

/* ── Context / status matrix ─────────────────────────────────────────── */

export const ContextOnly: Story = { args: {} };

/** Binary, empty-file and permission changes retain the workspace review entry. */
export const ZeroLineChanges: Story = {
  args: { pr: null, projectName: null, branch: null, diffStat: { add: 0, del: 0, files: 2 } },
};

export const ZeroLineChangesMobile: Story = {
  args: { ...ZeroLineChanges.args, compactMachineInfo: true, width: 375 },
};

/** Mixed comparisons keep the ordinary text line summary. */
export const MixedTextAndBinaryChanges: Story = {
  args: { pr: null, diffStat: { add: 12, del: 3, files: 3 } },
};

const LOCAL_MACHINE: SessionMachineInfo = {
  machineId: 'story-machine' as SessionMachineInfo['machineId'],
  name: 'MacBook-Pro.local',
  isOwn: true,
  isCurrent: true,
  onlineStatus: 'online',
};

export const MachineOnly: Story = {
  args: {
    machine: LOCAL_MACHINE,
    projectName: null,
    branch: null,
    pr: null,
    diffStat: null,
  },
};

export const MachineWithContext: Story = { args: { machine: LOCAL_MACHINE } };

export const MachineDetails: Story = {
  args: {
    machine: {
      ...LOCAL_MACHINE,
      isOwn: false,
      ownerName: 'Maya Chen',
      resources: { cp: 340, cc: 14, mu: 184, mt: 360, df: 4120, dt: 10240 },
    },
  },
  globals: { locale: 'en' },
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole('button', {
        name: 'Machine details: MacBook-Pro.local',
      })
    );
  },
};

export const CloudMachineDetails: Story = {
  args: {
    machine: {
      machineId: 'story-cloud-machine' as SessionMachineInfo['machineId'],
      name: 'Lody Cloud Machine',
      isOwn: true,
      onlineStatus: 'online',
      cloud: {
        shape: 'b-16',
        region: 'ap-southeast-1',
        displayState: 'awake',
        provisionStage: null,
      },
      resources: { cp: 340, cc: 16, mu: 184, mt: 320, df: 4120, dt: 10240 },
    },
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole('button', {
        name: /Lody Cloud Machine/,
      })
    );
  },
};

export const MachineWithContextNarrow: Story = {
  args: {
    machine: { ...LOCAL_MACHINE, name: 'Maya-Engineering-MacBook-Pro.local' },
    width: 420,
    projectName: 'LodyAI/Lody',
    branch: 'feat/machine-info',
  },
};

/** Side-chat width: the machine keeps only its icon and nothing leaves the bar. */
export const MachineWithPrSideChatWidth: Story = {
  args: {
    machine: { ...LOCAL_MACHINE, name: 'codex-happy' },
    width: 260,
    workspaceLocation: { kind: 'github-worktree', path: '/tmp/lody' },
    projectName: null,
    branch: null,
    prCiRuns: CI_PASSING,
    diffStat: { add: 10365, del: 2048 },
    actionLabels: ['Commit & Push', 'Fix CI Errors'],
  },
};

export const MachineUnknownStatus: Story = {
  ...MachineOnly,
  args: {
    ...MachineOnly.args,
    machine: { ...LOCAL_MACHINE, isOwn: false, onlineStatus: 'unknown' },
  },
};

export const MobileMachineWithActions: Story = {
  args: {
    machine: LOCAL_MACHINE,
    compactMachineInfo: true,
    width: 375,
    projectName: 'LodyAI/Lody',
    branch: null,
    pr: null,
    goal: makeGoal(),
    scheduledTasks: [makeWakeup(12 * 60_000)],
    actionLabels: ['Create PR', 'Commit & Push'],
  },
};

export const MobilePrivateMachineWithAction: Story = {
  args: {
    machine: LOCAL_MACHINE,
    compactMachineInfo: true,
    width: 375,
    projectName: 'LodyAI/Lody',
    branch: null,
    pr: null,
    privateAccessStatus: {
      label: 'Private · Only you',
      description: 'Only you can access this private session',
      onAction: fn(),
    },
    actionLabels: ['Create PR'],
  },
};

export const MobileMachineLongName: Story = {
  args: {
    ...MachineWithContextNarrow.args,
    compactMachineInfo: true,
    width: 375,
    branch: null,
  },
};

export const MobileMachineUnknownStatus: Story = {
  args: { ...MachineUnknownStatus.args, compactMachineInfo: true, width: 375 },
};

export const ContextWithMachineOffline: Story = {
  args: { status: { kind: 'machine-offline', machineName: 'zx MacBook-Pro.local' } },
};

export const ContextWithMachineRemoved: Story = {
  args: { status: { kind: 'machine-removed' } },
};

export const NoPr: Story = { args: { pr: null } };

/** A conversation that created several PRs: the marker shows the current one and lists all. */
const prHistoryMeta = {
  pullRequests: [
    { url: 'https://github.com/loro-dev/lody/pull/2850', status: 'closed' },
    { url: 'https://github.com/loro-dev/lody/pull/2871', status: 'merged' },
    { url: 'https://github.com/loro-dev/lody/pull/2894', status: 'open' },
  ],
} as SessionMeta;
export const PrHistory: Story = {
  args: {
    pr: prHistoryMeta.pullRequests![2],
    prHistory: getSessionGitHubState(prHistoryMeta).pullRequestHistory,
  },
};

/** Linked pull requests: the PR marker lists every PR the Session holds, with link and unlink. */
function LinkedPullRequestsBar(props: Parameters<typeof StoryHarness>[0]) {
  const links = useStoryPullRequestLinks(linkedPullRequestsMeta);
  const state = getSessionGitHubState(linkedPullRequestsMeta);
  return (
    <StoryHarness
      {...props}
      projectName="LodyAI/Lody"
      branch="session/68583a0c"
      pr={state.latestPr}
      prCiState={state.latestPrState?.s}
      prLinks={links}
    />
  );
}
export const LinkedPullRequests: Story = {
  render: (args) => <LinkedPullRequestsBar {...args} />,
};
export const LinkedPullRequestsDark: Story = {
  ...LinkedPullRequests,
  globals: { theme: 'dark' },
};

function ObservationHarness({ ownerMeta }: { ownerMeta: SessionMeta }) {
  const { t } = useTranslation();
  const state = getSessionGitHubState(ownerMeta);
  const labels: Record<string, string> = {
    'create-pr': t('sessions.createPr', 'Create PR'),
    'create-draft-pr': t('sessions.createDraftPr', 'Create Draft PR'),
    'commit-and-push': t('sessions.commitAndPush', 'Commit & Push'),
  };
  const actionIds = resolveSessionInfoBarGitHubActionIds({
    ...state,
    canMutatePr: false,
    isAgentBusy: false,
    prStatus: state.latestPr?.status,
    prCiState: state.latestPrState?.s,
    prMergeState: state.latestPrState?.m,
  });
  return (
    <StoryHarness
      projectName={state.repoFullName}
      branch={ownerMeta.branchName}
      pr={state.latestPr}
      prCiState={state.latestPrState?.s}
      diffStat={ownerMeta.diffStats?.allChange}
      actionLabels={actionIds.map((id) => labels[id] ?? id)}
    />
  );
}

export const DiscoveredPrAssociationRejected: StoryObj<typeof ObservationHarness> = {
  render: (args) => <ObservationHarness {...args} />,
  args: {
    ownerMeta: {
      userId: 'synthetic-user',
      project: { kind: 'local', localProjectId: 'local-1', githubRepoFullName: 'owner/repo' },
      branchName: 'feat/x',
      workspaceDirty: true,
      diffStats: { allChange: { add: 12, del: 3 } },
      pullRequests: [{ url: 'https://github.com/owner/repo/pull/55', status: 'draft' }],
      pullRequestState: {
        'https://github.com/owner/repo/pull/55': { t: 1720000000, s: 'f', m: 'c' },
      },
    } as unknown as SessionMeta,
  },
};

const worktreeLocation = {
  kind: 'worktree' as const,
  path: '/Users/zx/.lody/worktrees/loro-dev-lody/feat-presence',
};
const folderLocation = { kind: 'folder' as const, path: '/Users/zx/Code/lody' };
const githubWorktreeLocation = {
  kind: 'github-worktree' as const,
  path: '/Users/zx/.lody/worktrees/loro-dev-lody/feat-presence',
};

/** Worktree session without a PR: the leading glyph is the worktree copy control. */
export const WorktreeNoPr: Story = {
  name: 'Worktree (no PR)',
  args: { workspaceLocation: worktreeLocation, pr: null },
};

/** A changed local worktree without a PR collects its GitHub actions in the context stage. */
export const WorktreeChangedCreatePr: Story = {
  name: 'Worktree changed (Create PR)',
  args: {
    workspaceLocation: worktreeLocation,
    pr: null,
    actionLabels: ['Create PR', 'Commit & Push'],
  },
};

/** A changed worktree with only one available action renders Create PR without a dropdown. */
export const WorktreeChangedCreatePrOnly: Story = {
  name: 'Worktree changed (Create PR only)',
  args: {
    workspaceLocation: worktreeLocation,
    pr: null,
    actionLabels: ['Create PR'],
  },
};

/** A lone action stays directly visible and does not add an empty overflow trigger. */
export const SingleAction: Story = {
  args: { actionLabels: ['Merge PR'] },
};

/** Worktree session with a PR: the leading icon shows PR state, so the worktree
 *  copy control rides in the leading slot after the PR/CI. */
export const WorktreeWithPr: Story = {
  name: 'Worktree (with PR)',
  args: { workspaceLocation: worktreeLocation },
};

/** Local-folder session without a PR: the leading glyph is a folder copy control
 *  (symmetric with the worktree case). */
export const LocalFolderNoPr: Story = {
  name: 'Local folder (no PR)',
  args: { workspaceLocation: folderLocation, pr: null, projectName: 'lody' },
};

/** GitHub session without a PR: since a GitHub project is always a worktree, the
 *  leading glyph is the GitHub mark (still a copy-path control) rather than the
 *  redundant worktree mark. */
export const GitHubWorktreeNoPr: Story = {
  name: 'GitHub worktree (no PR)',
  args: { workspaceLocation: githubWorktreeLocation, pr: null, projectName: 'loro-dev/lody' },
};

/** GitHub session with a PR: the leading icon shows PR state, so the GitHub
 *  copy-path control rides in the leading slot after the PR/CI. */
export const GitHubWorktreeWithPr: Story = {
  name: 'GitHub worktree (with PR)',
  args: { workspaceLocation: githubWorktreeLocation, projectName: 'loro-dev/lody' },
};

/** Local-folder session with a PR: the folder copy control rides in the leading slot. */
export const LocalFolderWithPr: Story = {
  name: 'Local folder (with PR)',
  args: { workspaceLocation: folderLocation, projectName: 'lody' },
};

export const MergedPrLargeDiff: Story = {
  args: { pr: mergedPr, diffStat: { add: 12345, del: 6789 } },
};

export const StatusOnlyNoContext: Story = {
  args: {
    status: { kind: 'machine-offline', machineName: 'zx MacBook-Pro.local' },
    projectName: null,
    branch: null,
    pr: null,
    diffStat: null,
  },
};

/* ── Goal chip ───────────────────────────────────────────────────────── */

export const GoalActive: Story = { args: { goal: makeGoal() } };

export const GoalPaused: Story = { args: { goal: makeGoal({ status: 'paused' }) } };

export const GoalComplete: Story = { args: { goal: makeGoal({ status: 'complete' }) } };

export const GoalCleared: Story = { args: { goal: makeGoal({ status: 'cleared' }) } };

export const GoalBlocked: Story = { args: { goal: makeGoal({ status: 'blocked' }) } };

export const GoalWithMetrics: Story = {
  args: {
    goal: makeGoal({ tokensUsed: 184_000, tokenBudget: 500_000, timeUsedSeconds: 47 * 60 }),
  },
};

export const GoalPendingCommand: Story = {
  args: { goal: makeGoal(), goalPending: 'pause' },
};

export const GoalLongObjective: Story = {
  args: { goal: makeGoal({ objective: LONG_OBJECTIVE }) },
};

/* ── Schedule chip ───────────────────────────────────────────────────── */

export const ScheduleWakeupSoon: Story = {
  args: { scheduledTasks: [makeWakeup(45_000)] },
};

export const ScheduleCronRecurring: Story = {
  args: { scheduledTasks: [makeCron('0 9 * * *', true)] },
};

export const ScheduleMultiple: Story = {
  args: {
    scheduledTasks: [
      makeWakeup(4 * 60_000, 'Poll the deploy status and continue the release.'),
      makeCron('0 9 * * *', true),
      makeCron('30 18 * * 5', false, 'One-shot: prepare the weekly retro notes.'),
    ],
  },
};

export const AssociatedScheduleSingle: Story = {
  args: {
    projectName: null,
    branch: null,
    pr: null,
    diffStat: null,
    associatedSchedules: [
      {
        scheduleId: 'sched-standup',
        title: 'Morning standup digest',
        trigger: { kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
        timeZone: 'Asia/Shanghai',
        nextRunAt: getServerNow() + 45 * 60_000,
        recurring: true,
        onOpen: fn(),
      },
    ],
  },
};

export const AssociatedSchedulesMultiple: Story = {
  args: {
    projectName: null,
    branch: null,
    pr: null,
    diffStat: null,
    associatedSchedules: [
      {
        scheduleId: 'sched-deploy-check',
        title: 'Check staging rollout',
        trigger: {
          kind: 'once',
          at: new Date(getServerNow() + 18 * 60_000).toISOString(),
        },
        timeZone: 'UTC',
        nextRunAt: getServerNow() + 18 * 60_000,
        recurring: false,
        onOpen: fn(),
      },
      {
        scheduleId: 'sched-daily-summary',
        title: 'Daily PR triage',
        trigger: { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Shanghai' },
        timeZone: 'Asia/Shanghai',
        nextRunAt: getServerNow() + 6 * 3600_000,
        recurring: true,
        onOpen: fn(),
      },
      {
        scheduleId: 'sched-blocked',
        title: 'Nightly benchmark',
        trigger: { kind: 'cron', expression: '0 2 * * *', timeZone: 'UTC' },
        timeZone: 'UTC',
        nextRunAt: undefined,
        recurring: true,
        queueState: 'blocked',
        blockedCode: 'machine_offline',
        onOpen: fn(),
      },
    ],
  },
};

export const AssociatedSchedulesWithContext: Story = {
  args: {
    associatedSchedules: [
      {
        scheduleId: 'sched-standup',
        title: 'Morning standup digest',
        trigger: { kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
        timeZone: 'Asia/Shanghai',
        nextRunAt: getServerNow() + 25 * 60_000,
        recurring: true,
        onOpen: fn(),
      },
      {
        scheduleId: 'sched-followup',
        title: 'Post-release check',
        trigger: {
          kind: 'interval',
          everyMs: 3600_000,
          anchorAt: new Date(getServerNow()).toISOString(),
        },
        timeZone: 'UTC',
        nextRunAt: getServerNow() + 60 * 60_000,
        recurring: true,
        onOpen: fn(),
      },
    ],
  },
};

/* ── PR CI chip ──────────────────────────────────────────────────────── */

export const CiPassing: Story = { args: { prCiRuns: CI_PASSING } };

export const Mergeable: Story = {
  args: { prCiRuns: CI_PASSING, mergeAction: true },
};

export const DraftReadyForReview: Story = {
  args: {
    pr: draftPr,
    prCiRuns: CI_PASSING,
    actionLabels: ['Ready for review'],
  },
};

/** Uncommitted work on a mergeable PR. Commit & Push outranks Merge, so the
 *  split button is demoted to a plain chevron item that still merges with the
 *  selected method — merging a stale PR head is exactly the mistake this ranking
 *  exists to prevent. */
export const DirtyWorktreeOutranksMerge: Story = {
  name: 'Dirty worktree outranks Merge',
  args: {
    prCiRuns: CI_PASSING,
    actionLabels: ['Commit & Push'],
    mergeAction: true,
  },
};

export const CiFailing: Story = { args: { prCiRuns: CI_FAILING } };

/* ── Auto delivery in the right-side More menu ───────────────────────── */

/** Available inside the Merge split button's dropdown menu. */
export const AutoDeliveryAvailable: Story = {
  args: {
    prCiRuns: CI_RUNNING,
    mergeAction: true,
    autoDelivery: { available: true, active: false },
  },
};

/** On: shows a subtle dot on the trigger and Active badge inside the menu. */
export const AutoDeliveryOn: Story = {
  args: {
    prCiRuns: CI_RUNNING,
    mergeAction: true,
    autoDelivery: { available: true, active: true },
  },
};

/** Before a PR exists and with no primary action: standalone More button stays reachable. */
export const AutoDeliveryBeforePr: Story = {
  args: {
    pr: null,
    diffStat: null,
    autoDelivery: { available: true, active: false },
  },
};

/** Encrypted workspaces run no PR poller: disabled inside the menu with its reason. */
export const AutoDeliveryEncryptedWorkspace: Story = {
  args: {
    pr: null,
    actionLabels: ['Create PR', 'Commit & Push'],
    autoDelivery: { available: false, active: false, disabledReason: 'encrypted-workspace' },
  },
};

/** The Session's machine cannot be reached, so its automation settings cannot change. */
export const AutoDeliveryMachineUnreachable: Story = {
  args: {
    status: { kind: 'machine-offline', machineName: 'zx MacBook-Pro.local' },
    prCiRuns: CI_PASSING,
    mergeAction: true,
    autoDelivery: { available: false, active: false, disabledReason: 'machine-unreachable' },
  },
};

/** Narrow bars keep the right-side action and More menu compact. */
export const AutoDeliveryNarrow: Story = {
  args: {
    width: 420,
    prCiRuns: CI_PASSING,
    mergeAction: true,
    autoDelivery: { available: true, active: false },
  },
};

export const CiFailingWithActions: Story = {
  args: {
    prCiRuns: CI_FAILING,
    actionLabels: ['Commit & Push', 'Fix CI Errors'],
  },
};

export const CiRunning: Story = { args: { prCiRuns: CI_RUNNING } };

/* ── Everything at once / squeeze ────────────────────────────────────── */

export const EverythingAtOnce: Story = {
  args: {
    status: { kind: 'machine-offline', machineName: 'zx MacBook-Pro.local' },
    goal: makeGoal(),
    scheduledTasks: [makeWakeup(12 * 60_000), makeCron('0 9 * * *', true)],
    prCiRuns: CI_FAILING,
    withPreview: true,
  },
};

/** Preview available: a plain emerald action chip at the end of the cluster. */
export const WithPreviewAction: Story = {
  args: { withPreview: true },
};

export const EverythingLongNamesNarrow: Story = {
  args: {
    width: 480,
    status: { kind: 'machine-offline', machineName: 'zx MacBook-Pro.local' },
    goal: makeGoal(),
    scheduledTasks: [makeWakeup(12 * 60_000)],
    projectName: LONG_PROJECT,
    branch: LONG_BRANCH,
  },
};

/** Phone-width squeeze: everything present at 360px. */
export const MobileNarrowEverything: Story = {
  args: {
    width: 360,
    status: { kind: 'machine-offline', machineName: 'zx MacBook-Pro.local' },
    goal: makeGoal(),
    scheduledTasks: [makeWakeup(12 * 60_000)],
    prCiRuns: CI_FAILING,
    actionLabels: ['Commit & Push', 'Fix CI Errors'],
    withPreview: true,
  },
};

export const GoalAndScheduleNoContext: Story = {
  args: {
    goal: makeGoal(),
    scheduledTasks: [makeWakeup(12 * 60_000)],
    projectName: null,
    branch: null,
    pr: null,
    diffStat: null,
  },
};

/* ── Syncing (desktop ambient catch-up) ──────────────────────────────── */

/** Desktop doc catch-up: a quiet spinner pinned to the bar's right edge. */
export const Syncing: Story = { args: { syncing: true } };

/** Syncing under pressure: the stage truncates, the spinner never does. */
export const SyncingEverythingNarrow: Story = {
  args: {
    width: 480,
    syncing: true,
    status: { kind: 'machine-offline', machineName: 'zx MacBook-Pro.local' },
    goal: makeGoal(),
    scheduledTasks: [makeWakeup(12 * 60_000)],
    prCiRuns: CI_FAILING,
    withPreview: true,
  },
};

/** Regression: on a context-less chat session syncing alone must still
 *  render the bar — no staged item, no divider, spinner pinned right. */
export const SyncOnly: Story = {
  args: {
    projectName: null,
    branch: null,
    pr: null,
    diffStat: null,
    syncing: true,
  },
};

/** With no items and no syncing the bar still hides entirely. */
export const EmptyNotSyncingHidden: Story = {
  args: {
    projectName: null,
    branch: null,
    pr: null,
    diffStat: null,
  },
};

/* ── Recency-driven focus ────────────────────────────────────────────── */

/**
 * Interactive: use the buttons to add the goal / schedule AFTER mount and
 * watch the expanded slot hand off to the newest event (and stay there).
 * Clicking a collapsed icon moves focus; clicking the expanded item opens
 * its popover / the PR tab.
 */
function PeekPlayground() {
  const [goal, setGoal] = useState<SessionGoalMessage | null>(null);
  const [tasks, setTasks] = useState<PendingScheduledTask[]>([]);
  return (
    <div {...stylex.props(storyLayout.stack2)}>
      <div {...stylex.props(storyLayout.row)}>
        <button
          type="button"
          {...stylex.props(storyLayoutStyles.canvas)}
          onClick={() => setGoal(makeGoal())}
        >
          + goal appears
        </button>
        <button
          type="button"
          {...stylex.props(storyLayoutStyles.canvas)}
          onClick={() => setGoal((g) => (g ? makeGoal({ status: 'paused' }) : g))}
        >
          pause goal (re-focus)
        </button>
        <button
          type="button"
          {...stylex.props(storyLayoutStyles.canvas)}
          onClick={() => setTasks([makeWakeup(9 * 60_000)])}
        >
          + schedule appears
        </button>
        <button
          type="button"
          {...stylex.props(storyLayoutStyles.canvas)}
          onClick={() => {
            setGoal(null);
            setTasks([]);
          }}
        >
          reset
        </button>
      </div>
      <div {...stylex.props(storyLayout.frame2)} />
      <SessionInfoBar
        status={null}
        goal={goal}
        goalCommands={SESSION_GOAL_COMMANDS}
        onGoalCommand={fn()}
        onGoalDismiss={() => setGoal(null)}
        scheduledTasks={tasks}
        projectName="loro-dev/lody"
        branch="feat/presence-machine-online-session-status"
        pr={openPr}
        onOpenPr={fn()}
        diffStat={{ add: 128, del: 42 }}
      />
      <div {...stylex.props(storyLayoutStyles.frame)}>(composer placeholder)</div>
    </div>
  );
}

export const RecencyFocus: Story = {
  render: () => <PeekPlayground />,
};

const ownedPalette = {
  '--input': '210 45% 70%',
  '--input-border': '283 65% 42%',
  '--composer': '165 25% 92%',
  '--color-amber-300': 'oklch(75% 0.15 72)',
  '--color-emerald-600': 'oklch(48% 0.12 162)',
  '--color-emerald-400': 'oklch(78% 0.13 170)',
} as CSSProperties;

function OwnedColourScope({ root, children }: { root: boolean; children: ReactNode }) {
  useLayoutEffect(() => {
    if (!root) return undefined;
    const element = document.documentElement;
    const previous = Object.keys(ownedPalette).map((name) => [
      name,
      element.style.getPropertyValue(name),
    ]);
    for (const [name, value] of Object.entries(ownedPalette))
      element.style.setProperty(name, value);
    return () => {
      for (const [name, value] of previous) {
        if (value) element.style.setProperty(name, value);
        else element.style.removeProperty(name);
      }
    };
  }, [root]);
  return children;
}

function OwnedInfoBarFixture({
  compact = false,
  scope,
  nested = false,
}: {
  compact?: boolean;
  scope?: 'root' | 'subtree';
  nested?: boolean;
}) {
  const [action, setAction] = useState('Ready');
  const [pointer, setPointer] = useState('none');
  const renderBar = () => (
    <SessionInfoBar
      status={null}
      machine={compact ? LOCAL_MACHINE : undefined}
      compactMachineInfo={compact}
      privateAccessStatus={{
        label: 'Private · Only synthetic owner 中文长标签',
        description: 'Only synthetic owner can access this session',
        onAction: () => setAction('Privacy action'),
      }}
      onOpenBrowser={() => setAction('Browser action')}
      onOpenIosSimulator={() => setAction('Simulator action')}
    />
  );
  const themed = (outer: string, inner?: string) => (
    <section className={outer} data-info-bar-owned-theme={`${outer}/${inner ?? 'none'}`}>
      <p style={{ margin: '8px 0', fontSize: 12 }}>
        {outer}
        {inner ? ` → ${inner}` : ''}
      </p>
      {inner ? <div className={inner}>{renderBar()}</div> : renderBar()}
    </section>
  );
  return (
    <OwnedColourScope root={scope === 'root'}>
      <main
        data-info-bar-owned-fixture
        data-info-bar-owned-scope={scope ?? 'default'}
        onPointerDownCapture={(event) =>
          setPointer(`${event.pointerType}:${String(event.isTrusted)}`)
        }
        onKeyDownCapture={(event) => setPointer(`keyboard:${event.key}:${String(event.isTrusted)}`)}
        style={{
          width: 'min(760px, calc(100vw - 32px))',
          paddingBlock: 16,
          ...(scope === 'subtree' ? ownedPalette : {}),
        }}
      >
        <output
          data-info-bar-owned-result
          data-pointer={pointer}
          style={{ display: 'block', marginBottom: 16 }}
        >
          {action}
        </output>
        {nested ? (
          <>
            {themed('dark-scope')}
            {themed('light-scope')}
            {themed('dark-scope', 'light-scope')}
            {themed('light-scope', 'dark-scope')}
          </>
        ) : (
          renderBar()
        )}
      </main>
    </OwnedColourScope>
  );
}

export const OwnedColours: Story = { render: () => <OwnedInfoBarFixture /> };
export const OwnedCompactColours: Story = { render: () => <OwnedInfoBarFixture compact /> };
export const OwnedRootPalette: Story = { render: () => <OwnedInfoBarFixture scope="root" /> };
export const OwnedSubtreePalette: Story = { render: () => <OwnedInfoBarFixture scope="subtree" /> };
export const OwnedNestedThemes: Story = { render: () => <OwnedInfoBarFixture nested /> };
export const AndroidPreview: Story = {
  args: { simulatorPreview: 'android' },
};

export const BothSimulatorPreviews: Story = {
  args: { simulatorPreview: 'both' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /iOS.*Android/ }));
  },
};

export const MobileSimulatorPreviews: Story = {
  ...BothSimulatorPreviews,
  args: { simulatorPreview: 'both', compactMachineInfo: true, width: 360 },
};
