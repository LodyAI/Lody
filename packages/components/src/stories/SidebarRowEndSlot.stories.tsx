import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';

import {
  SessionPrIcon,
  SessionRowWorktreeIndicator,
  SidebarIdleSessionsSync,
  SidebarRowEndSlot,
} from '@/components/sidebar-row-shared';
import {
  SidebarUpdatedSessionList,
  type SidebarUpdatedItem,
} from '@/components/sidebar-updated-session-list';
import { themeColors } from '@/style/theme-colors.stylex';

const styles = stylex.create({
  list: { display: 'flex', width: '280px', flexDirection: 'column', gap: '1px', padding: '8px' },
  sectionContainer: {
    width: '300px',
    padding: '8px',
    backgroundColor: themeColors.sidebar,
  },
  row: {
    display: 'flex',
    height: '28px',
    alignItems: 'center',
    gap: '6px',
    paddingInline: '8px',
    fontSize: '13px',
  },
  title: { minWidth: 0, flexGrow: 1, overflow: 'hidden', whiteSpace: 'nowrap' },
  marks: { display: 'flex', alignItems: 'center', gap: '6px' },
});

const IDLE_ROW_IDS = new Set(['idle-only', 'idle-pr']);

const rows: Array<{
  id: string;
  title: string;
  worktree: boolean;
  pr: boolean;
  idle?: boolean;
  unread?: boolean;
}> = [
  { id: 'open-pr', title: 'Open PR', worktree: false, pr: true },
  { id: 'worktree-only', title: 'Worktree only', worktree: true, pr: false },
  { id: 'worktree-pr', title: 'Worktree with PR', worktree: true, pr: true },
  { id: 'idle-only', title: 'Idle only', worktree: false, pr: false, idle: true },
  { id: 'idle-pr', title: 'Idle with PR', worktree: false, pr: true, idle: true },
  { id: 'unread', title: 'Unread', worktree: true, pr: true, unread: true },
];

const STORY_NOW = new Date('2026-12-24T00:00:00.000Z');
const SECTION_IDLE_ROW_IDS = new Set(['ops-smoke', 'ops-nightly', 'ops-errors']);

const sectionItems: SidebarUpdatedItem[] = [
  {
    id: 'ops-smoke',
    kind: 'local',
    title: 'Run desktop smoke checks',
    sectionLabel: 'Operations',
    latestMessageAt: new Date('2026-12-10T00:00:00.000Z'),
    prStatus: 'merged',
    prUrl: 'https://github.com/lodyai/lody/pull/101',
  },
  {
    id: 'ops-mirror',
    kind: 'local',
    title: 'Upload mirror artifacts',
    sectionLabel: 'Operations',
    latestMessageAt: new Date('2026-12-23T22:00:00.000Z'),
    prStatus: 'merged',
    prUrl: 'https://github.com/lodyai/lody/pull/102',
  },
  {
    id: 'ops-release',
    kind: 'local',
    title: 'Promote main to stable',
    sectionLabel: 'Operations',
    latestMessageAt: new Date('2026-12-23T20:00:00.000Z'),
    prStatus: 'merged',
    prUrl: 'https://github.com/lodyai/lody/pull/103',
  },
  {
    id: 'ops-child-1',
    kind: 'local',
    title: 'Fix iOS runtime mismatch',
    sectionLabel: 'Operations',
    openedByRowSessionId: 'ops-release',
    latestMessageAt: new Date('2026-12-23T19:00:00.000Z'),
    prStatus: 'merged',
    prUrl: 'https://github.com/lodyai/lody/pull/104',
  },
  {
    id: 'ops-child-2',
    kind: 'local',
    title: 'Stabilize sidebar search E2E',
    sectionLabel: 'Operations',
    openedByRowSessionId: 'ops-release',
    latestMessageAt: new Date('2026-12-23T18:00:00.000Z'),
    prStatus: 'merged',
    prUrl: 'https://github.com/lodyai/lody/pull/105',
  },
  {
    id: 'ops-nightly',
    kind: 'local',
    title: 'Publish nightly and stable builds',
    sectionLabel: 'Operations',
    latestMessageAt: new Date('2026-12-12T00:00:00.000Z'),
    prStatus: 'merged',
    prUrl: 'https://github.com/lodyai/lody/pull/106',
  },
  {
    id: 'ops-errors',
    kind: 'local',
    title: 'Review weekly error digest and trends',
    sectionLabel: 'Operations',
    latestMessageAt: new Date('2026-12-11T00:00:00.000Z'),
  },
  {
    id: 'ops-script',
    kind: 'local',
    title: 'Locate coupon generator script',
    sectionLabel: 'Operations',
    latestMessageAt: new Date('2026-12-22T00:00:00.000Z'),
    prStatus: 'merged',
    prUrl: 'https://github.com/lodyai/lody/pull/107',
  },
];

function Rows() {
  return (
    <div {...stylex.props(styles.list)} data-trailing-column-story="">
      <SidebarIdleSessionsSync idleSessionIds={IDLE_ROW_IDS} />
      {rows.map((row) => (
        <div key={row.id} data-end-slot-row={row.title} {...stylex.props(styles.row)}>
          <span {...stylex.props(styles.title)}>{row.title}</span>
          <SidebarRowEndSlot
            sessionId={row.id}
            hasUnreadMessages={row.unread}
            restIcon={
              row.worktree || row.pr ? (
                <span {...stylex.props(styles.marks)}>
                  <SessionRowWorktreeIndicator isWorktree={row.worktree} atEnd={!row.pr} />
                  {row.pr ? <SessionPrIcon compact prStatus="open" /> : null}
                </span>
              ) : undefined
            }
          />
        </div>
      ))}
    </div>
  );
}

function SectionRowsDemo() {
  return (
    <div {...stylex.props(styles.sectionContainer)} data-section-rows-story="">
      <SidebarIdleSessionsSync idleSessionIds={SECTION_IDLE_ROW_IDS} />
      <SidebarUpdatedSessionList
        items={sectionItems}
        now={STORY_NOW}
        grouping="manual"
        showPinnedIcon={false}
        labels={{ heading: 'Operations', emptyTitle: '', emptyDescription: '' }}
        onSelectItem={() => {}}
        onArchiveItem={() => {}}
      />
    </div>
  );
}

const meta = {
  title: 'Sidebar/Row End Slot',
  render: () => <Rows />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** Every row's last mark (PR, worktree, idle or status) shares one trailing column. */
export const TrailingColumn: Story = {};

/** Full sidebar section rows mixing idle marks, merged PR icons, and nested children. */
export const SectionRows: Story = {
  render: () => <SectionRowsDemo />,
};
