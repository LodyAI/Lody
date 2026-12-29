import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import type { LocalProjectId, MachineId } from '@lody/shared';

import {
  SessionInfoCard,
  SessionInfoHoverCard,
  type SessionInfoCardProps,
} from '@/components/session-info-hover-card';
import type { PrCiRun } from '@/components/sessions/session-info-chips';
const hoverRowStyles = stylex.create({
  row: {
    display: 'flex',
    width: '100%',
    cursor: 'pointer',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 2)',
    borderRadius: 'var(--radius-md)',
    paddingInline: 'calc(var(--spacing) * 2)',
    paddingBlock: 'calc(var(--spacing) * 1.5)',
    fontSize: 'var(--text-sm)',
    lineHeight: 'var(--text-sm--line-height)',
    backgroundColor: {
      default: null,
      ':hover': { '@media (hover: hover)': 'hsl(var(--sidebar-hover) / 1)' },
    },
  },
  changes: {
    flexShrink: 0,
    fontSize: '11px',
    fontVariantNumeric: 'tabular-nums',
    color: 'hsl(var(--code-added) / 1)',
  },
});

const storyLayoutStyles = stylex.create({
  frame: {
    width: 'calc(var(--spacing) * 64)',
    borderRadius: 'var(--radius-lg)',
    borderStyle: 'solid',
    borderWidth: '1px',
    borderColor: 'hsl(var(--border) / 1)',
    padding: 'calc(var(--spacing) * 2)',
  },
  stack: {
    display: 'flex',
    width: 'calc(var(--spacing) * 64)',
    flexDirection: 'column',
    borderRadius: 'var(--radius-lg)',
    borderStyle: 'solid',
    borderWidth: '1px',
    borderColor: 'hsl(var(--border) / 1)',
    padding: 'calc(var(--spacing) * 2)',
  },
});

const storyLayout = stylex.create({
  frame: {
    height: 'calc(var(--spacing) * 2)',
    width: 'calc(var(--spacing) * 2)',
    'flex-shrink': '0',
    'border-radius': 'calc(infinity * 1px)',
    'background-color': 'hsl(var(--primary))',
  },
  label: {
    'min-width': 'calc(var(--spacing) * 0)',
    flex: '1',
    overflow: 'hidden',
    'text-overflow': 'ellipsis',
    'white-space': 'nowrap',
  },
});

const now = new Date('2026-07-13T21:00:00Z');
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
const hoursAgo = (h: number) => minutesAgo(h * 60);
const daysAgo = (d: number) => hoursAgo(d * 24);

const ciPassing: PrCiRun[] = [
  { name: 'build', status: 'success', durationMs: 46_000 },
  { name: 'test (unit)', status: 'success', durationMs: 132_000 },
  { name: 'lint', status: 'success', durationMs: 18_000 },
];

const ciRunning: PrCiRun[] = [
  { name: 'build', status: 'success', durationMs: 44_000 },
  { name: 'test (e2e)', status: 'running' },
  { name: 'deploy preview', status: 'queued' },
];

const ciFailing: PrCiRun[] = [
  { name: 'build', status: 'success', durationMs: 41_000 },
  { name: 'test (unit)', status: 'failure', durationMs: 87_000 },
  { name: 'lint', status: 'skipped' },
];

const meta = {
  title: 'Sessions/SessionInfoCard',
  component: SessionInfoCard,
  parameters: { layout: 'centered' },
  argTypes: {
    historyBackend: { control: 'select', options: ['loro', 'roost'] },
  },
  args: {
    title: 'Fix data persistence race',
    latestMessageAt: hoursAgo(2),
    now,
    onOpenPullRequest: fn(),
    standalone: true,
  },
} satisfies Meta<typeof SessionInfoCard>;

export default meta;
type Story = StoryObj<typeof meta>;

const githubArgs = {
  kind: 'github',
  isWorktree: true,
  repo: { fullName: 'loro-dev/lody', provider: 'github' },
  machineName: 'Studio Mac',
  branchName: 'feat/persistence-race',
  prStatus: 'open',
  prNumber: 128,
  prUrl: 'https://github.com/loro-dev/lody/pull/128',
  addedLines: 312,
  deletedLines: 47,
} satisfies Partial<SessionInfoCardProps>;

export const GithubOpenWithCiPassing: Story = {
  args: { ...githubArgs, prCiRuns: ciPassing },
};

export const RoostHistory: Story = {
  args: { ...githubArgs, historyBackend: 'roost' },
};

export const LoroHistory: Story = {
  args: { ...githubArgs, historyBackend: 'loro' },
};

export const GithubOpenWithCiRollup: Story = {
  args: { ...githubArgs, prCiState: 's' },
};

export const TeamWithAuthor: Story = {
  name: 'Team scope (with Author row)',
  args: {
    ...githubArgs,
    author: { name: 'Alex Rivera', image: null },
    prCiRuns: ciPassing,
    sharing: {
      visibility: 'team',
      canManage: true,
      machineId: 'machine-story' as MachineId,
      localProjectId: null,
      machineName: 'Studio Mac',
      projectName: null,
    },
  },
};

export const PrivateLocalProject: Story = {
  args: {
    kind: 'local',
    title: 'Fix team onboarding',
    folderName: 'lody',
    machineName: 'Studio Mac',
    sharing: {
      visibility: 'private',
      privateReason: 'machine-and-project',
      canManage: true,
      machineId: 'machine-story' as MachineId,
      localProjectId: 'project-story' as LocalProjectId,
      machineName: 'Studio Mac',
      projectName: 'lody',
    },
  },
};

export const TeamVisibleChat: Story = {
  args: {
    kind: 'chat',
    title: 'Plan the next release',
    machineName: 'Studio Mac',
    sharing: {
      visibility: 'team',
      canManage: true,
      machineId: 'machine-story' as MachineId,
      localProjectId: null,
      machineName: 'Studio Mac',
      projectName: null,
    },
  },
};

export const GithubMergedWithCiRunning: Story = {
  args: {
    ...githubArgs,
    title: 'Ship presence heartbeat',
    prStatus: 'merged',
    prNumber: 99,
    latestMessageAt: minutesAgo(8),
    prCiRuns: ciRunning,
  },
};

export const GithubClosedWithCiFailing: Story = {
  args: {
    ...githubArgs,
    title: 'Spike: fabric shader LOD',
    prStatus: 'closed',
    prNumber: 74,
    latestMessageAt: daysAgo(3),
    prCiRuns: ciFailing,
  },
};

export const GithubNoCiFeed: Story = {
  name: 'GitHub (no CI feed yet)',
  args: { ...githubArgs, prCiRuns: undefined },
};

export const LocalWorktree: Story = {
  args: {
    kind: 'local',
    title: 'Refactor persistence layer',
    isWorktree: true,
    folderName: 'lody',
    machineName: 'Studio Mac',
    branchName: 'feat/persistence-refactor',
    latestMessageAt: hoursAgo(5),
  },
};

export const LocalPlain: Story = {
  args: {
    kind: 'local',
    title: 'Tidy up logging output',
    isWorktree: false,
    folderName: 'loro',
    machineName: 'MacBook Pro',
    branchName: 'main',
    latestMessageAt: daysAgo(1),
  },
};

export const ChatMinimal: Story = {
  args: {
    kind: 'chat',
    title: 'Brainstorm onboarding copy',
    latestMessageAt: minutesAgo(30),
  },
};

export const LongBranchName: Story = {
  args: {
    ...githubArgs,
    branchName: 'feature/extremely-long-branch-name-that-should-truncate-inside-the-card',
    prCiRuns: ciPassing,
  },
};

export const WokenFromSnooze: Story = {
  args: {
    ...githubArgs,
    title: 'Re-run flaky Safari suite',
    latestMessageAt: daysAgo(3),
    snoozedUntil: hoursAgo(2).getTime(),
    prCiRuns: ciPassing,
  },
};

export const SnoozedSameDay: Story = {
  args: {
    ...githubArgs,
    title: 'Re-run flaky Safari suite',
    latestMessageAt: hoursAgo(3),
    snoozedUntil: now.getTime() + 2 * 60 * 60_000,
    prCiRuns: ciPassing,
  },
};

export const SnoozedFutureDate: Story = {
  args: {
    ...githubArgs,
    title: 'Upgrade Electron to v36 beta',
    latestMessageAt: daysAgo(2),
    snoozedUntil: now.getTime() + 3 * 24 * 60 * 60_000,
    prCiRuns: undefined,
  },
};

export const Settled: Story = {
  args: {
    ...githubArgs,
    title: 'Ship fractional-index pin sections',
    latestMessageAt: hoursAgo(5),
    settledAt: hoursAgo(2).getTime(),
    prStatus: 'merged',
    prCiRuns: ciPassing,
  },
};

export const SettledMinimalChat: Story = {
  args: {
    kind: 'chat',
    title: 'Brainstorm onboarding copy',
    latestMessageAt: daysAgo(2),
    settledAt: daysAgo(1).getTime(),
  },
};

export const PlaceholderParentSnoozed: Story = {
  args: {
    ...githubArgs,
    title: 'Refactor sidebar Status view',
    note: 'The real conversation is not settled yet',
    latestMessageAt: hoursAgo(4),
    snoozedUntil: now.getTime() + 3 * 24 * 60 * 60_000,
  },
};

const galleryStyles = stylex.create({
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: 'calc(var(--spacing) * 4)',
    padding: 'calc(var(--spacing) * 6)',
    alignItems: 'start',
    backgroundColor: 'hsl(var(--background) / 1)',
  },
});

export const StatusGallery: Story = {
  parameters: { layout: 'fullscreen' },
  render: (args) => (
    <div {...stylex.props(galleryStyles.grid)}>
      <SessionInfoCard {...args} {...WokenFromSnooze.args} />
      <SessionInfoCard {...args} {...SnoozedSameDay.args} />
      <SessionInfoCard {...args} {...SnoozedFutureDate.args} />
      <SessionInfoCard {...args} {...Settled.args} />
      <SessionInfoCard {...args} {...SettledMinimalChat.args} />
      <SessionInfoCard {...args} {...PlaceholderParentSnoozed.args} />
    </div>
  ),
};

/**
 * Interactive: hover the row to open the card, then move the cursor into the card —
 * it stays open (hoverable), and the branch is copyable / the PR is clickable.
 */
export const HoverInteraction: Story = {
  args: { historyBackend: 'roost' },
  render: (args) => (
    <div {...stylex.props(storyLayoutStyles.frame)}>
      <SessionInfoHoverCard {...args} {...githubArgs} prCiRuns={ciPassing} standalone={false}>
        <div role="button" tabIndex={0} {...stylex.props(hoverRowStyles.row)}>
          <span {...stylex.props(storyLayout.frame)} />
          <span {...stylex.props(storyLayout.label)}>{args.title}</span>
          <span {...stylex.props(hoverRowStyles.changes)}>+312</span>
        </div>
      </SessionInfoHoverCard>
    </div>
  ),
};

const listRows: Array<Partial<SessionInfoCardProps> & { title: string }> = [
  { ...githubArgs, title: 'Fix data persistence race', prCiRuns: ciPassing },
  {
    ...githubArgs,
    title: 'Ship presence heartbeat',
    prStatus: 'merged',
    prNumber: 99,
    prCiRuns: ciRunning,
  },
  {
    ...githubArgs,
    title: 'Spike: fabric shader LOD',
    prStatus: 'closed',
    prNumber: 74,
    prCiRuns: ciFailing,
  },
  {
    kind: 'local',
    title: 'Refactor persistence layer',
    isWorktree: true,
    folderName: 'lody',
    machineName: 'Studio Mac',
    branchName: 'feat/persistence-refactor',
  },
];

/**
 * Run the pointer down the rows: the first card fades in after the warm-up,
 * then each next row's card replaces it in place, with no fade between them.
 */
export const HoverAcrossRows: Story = {
  render: (args) => (
    <div {...stylex.props(storyLayoutStyles.stack)}>
      {listRows.map((row) => (
        <SessionInfoHoverCard
          key={row.title}
          {...args}
          {...row}
          latestMessageAt={hoursAgo(2)}
          standalone={false}
        >
          <div
            role="button"
            tabIndex={0}
            data-row={row.title}
            {...stylex.props(hoverRowStyles.row)}
          >
            <span {...stylex.props(storyLayout.label)}>{row.title}</span>
          </div>
        </SessionInfoHoverCard>
      ))}
    </div>
  ),
};
