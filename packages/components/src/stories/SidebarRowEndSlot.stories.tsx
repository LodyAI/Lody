import { useMemo, useState } from 'react';
import { createStore, Provider } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import type {
  LocalProjectId,
  LocalProjectMeta,
  MachineId,
  SessionId,
  SessionMeta,
  SessionStatus,
} from '@lody/shared';
import { Tooltip } from '@lody/ui/tooltip';

import { LocalProjectItem } from '@/components/loro-app-sidebar';
import { SessionList, type SessionListRow } from '@/components/session-list';
import {
  SessionPrIcon,
  SessionRowWorktreeIndicator,
  SidebarIdleSessionsSync,
  SidebarRowEndSlot,
  SidebarWokenSessionsSync,
} from '@/components/sidebar-row-shared';
import {
  SidebarUpdatedSessionList,
  type SidebarUpdatedBucketKey,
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
  showMoreGrid: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '16px',
    padding: '16px',
    backgroundColor: themeColors.background,
  },
  showMoreColumn: {
    width: '280px',
    padding: '8px',
    backgroundColor: themeColors.sidebar,
  },
});

const IDLE_ROW_IDS = new Set(['idle-only', 'idle-pr']);
const WOKEN_ROW_IDS = new Set(['woken-only', 'woken-pr']);

const rows: Array<{
  id: string;
  title: string;
  worktree: boolean;
  pr: boolean;
  idle?: boolean;
  woken?: boolean;
  unread?: boolean;
}> = [
  { id: 'open-pr', title: 'Open PR', worktree: false, pr: true },
  { id: 'worktree-only', title: 'Worktree only', worktree: true, pr: false },
  { id: 'worktree-pr', title: 'Worktree with PR', worktree: true, pr: true },
  { id: 'woken-only', title: 'Woken only', worktree: false, pr: false, woken: true },
  { id: 'woken-pr', title: 'Woken with PR', worktree: false, pr: true, woken: true },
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
      <SidebarWokenSessionsSync wokenSessionIds={WOKEN_ROW_IDS} />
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

const SHOW_MORE_MACHINE_ID = 'machine-local' as MachineId;
const SHOW_MORE_PROJECT_ID = 'project-lody' as LocalProjectId;
const SHOW_MORE_PROJECT = {
  id: SHOW_MORE_PROJECT_ID,
  name: 'Lody',
  rootPath: '/workspace/lody',
  createdAtMs: Date.parse('2026-12-01T00:00:00.000Z'),
} satisfies LocalProjectMeta;
const EMPTY_CHILD_SESSIONS = new Map<string, SessionMeta[]>();
const EMPTY_LIVE_STATUSES: ReadonlyMap<string, SessionStatus> = new Map();
const EMPTY_COLLAPSED_OPENED_BY: Record<string, boolean> = {};
const SHOW_MORE_NOOP = () => {};

const showMoreUpdatedItems: SidebarUpdatedItem[] = Array.from({ length: 45 }, (_, index) => ({
  id: `updated-${index}`,
  kind: 'local',
  title: `Updated conversation ${index + 1}`,
  sectionLabel: 'Chats',
  latestMessageAt: STORY_NOW.getTime() - index * 60_000,
}));

const showMoreSessionListRows: SessionListRow[] = Array.from({ length: 12 }, (_, index) => ({
  sessionId: `chat-${index}`,
  title: `Chat conversation ${index + 1}`,
  repoFullName: null,
  branchName: '',
  latestMessageAt: STORY_NOW.getTime() - index * 60_000,
  addedLines: 0,
  deletedLines: 0,
  isWorking: false,
  hasUnreadMessages: false,
  isOffline: false,
  isWaitingPermission: false,
}));

const showMoreLocalSessions: SessionMeta[] = Array.from({ length: 12 }, (_, index) => ({
  id: `local-${index}` as SessionId,
  machineId: SHOW_MORE_MACHINE_ID,
  createdAt: '2026-12-20T00:00:00.000Z',
  lastMessageAt: STORY_NOW.getTime() - index * 60_000,
  lastReadAt: STORY_NOW.getTime() - index * 60_000,
  userId: 'user-1',
  cliType: 'builtin',
  agentType: 'codex',
  title: `Project conversation ${index + 1}`,
  project: {
    kind: 'local',
    localProjectId: SHOW_MORE_PROJECT_ID,
    machineId: SHOW_MORE_MACHINE_ID,
  },
}));

function ShowMoreRowsDemo() {
  const store = useMemo(() => createStore(), []);
  const [updatedRevealed, setUpdatedRevealed] = useState<
    Partial<Record<SidebarUpdatedBucketKey, number>>
  >({ all: 20 });
  const [localRevealed, setLocalRevealed] = useState(5);

  return (
    <Provider store={store}>
      <Tooltip.Provider>
        <div {...stylex.props(styles.showMoreGrid)}>
          <div {...stylex.props(styles.showMoreColumn)} data-show-more-list="updated">
            <SidebarUpdatedSessionList
              items={showMoreUpdatedItems}
              now={STORY_NOW}
              grouping="manual"
              showPinnedIcon={false}
              showProjectContext={false}
              revealedRowsByBucket={updatedRevealed}
              onShowMore={(key) =>
                setUpdatedRevealed((prev) => ({ ...prev, [key]: (prev[key] ?? 0) + 20 }))
              }
              onShowLess={(key) => setUpdatedRevealed((prev) => ({ ...prev, [key]: 0 }))}
              labels={{ heading: 'Chats', emptyTitle: '', emptyDescription: '' }}
              onSelectItem={SHOW_MORE_NOOP}
              onArchiveItem={SHOW_MORE_NOOP}
            />
          </div>
          <div {...stylex.props(styles.showMoreColumn)} data-show-more-list="session-list">
            <SessionList sessions={showMoreSessionListRows} repos={[]} />
          </div>
          <div {...stylex.props(styles.showMoreColumn)} data-show-more-list="local-project">
            <LocalProjectItem
              machineId={SHOW_MORE_MACHINE_ID}
              machineName="Local machine"
              project={SHOW_MORE_PROJECT}
              canRemoveProject={false}
              collapsed={false}
              revealedRows={localRevealed}
              isSelected={false}
              sessionsForProject={showMoreLocalSessions}
              childSessionsByParent={EMPTY_CHILD_SESSIONS}
              liveSessionStatuses={EMPTY_LIVE_STATUSES}
              formattedPath={SHOW_MORE_PROJECT.rootPath}
              defaultSessionTitle="Untitled"
              selectedSessionId={null}
              removeProjectLabel="Remove project"
              archiveTooltipLabel="Archive"
              archiveActionLabel="Archive"
              archiveConfirmLabel="Confirm"
              isMobile={false}
              toggleLabel="Toggle"
              onNavigateProject={SHOW_MORE_NOOP}
              onNavigateSession={SHOW_MORE_NOOP}
              onArchive={SHOW_MORE_NOOP}
              collapsedOpenedBySessionIds={EMPTY_COLLAPSED_OPENED_BY}
              onToggleOpenedBySessions={SHOW_MORE_NOOP}
              onToggleCollapsed={SHOW_MORE_NOOP}
              onShowMore={() => setLocalRevealed((prev) => prev + 5)}
              onShowLess={() => setLocalRevealed(0)}
              onRequestRemoval={SHOW_MORE_NOOP}
            />
          </div>
        </div>
      </Tooltip.Provider>
    </Provider>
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

/** One-line session rows paired with Show more / Show less across all desktop sidebar lists. */
export const ShowMoreRows: Story = {
  render: () => <ShowMoreRowsDemo />,
};
