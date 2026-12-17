import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';

import {
  SessionPrIcon,
  SessionRowWorktreeIndicator,
  SidebarRowEndSlot,
} from '@/components/sidebar-row-shared';

const styles = stylex.create({
  list: { display: 'flex', width: '280px', flexDirection: 'column', gap: '1px', padding: '8px' },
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

const rows: Array<{ title: string; worktree: boolean; pr: boolean; unread?: boolean }> = [
  { title: 'Open PR', worktree: false, pr: true },
  { title: 'Worktree only', worktree: true, pr: false },
  { title: 'Worktree with PR', worktree: true, pr: true },
  { title: 'Unread', worktree: true, pr: true, unread: true },
];

function Rows() {
  return (
    <div {...stylex.props(styles.list)}>
      {rows.map((row) => (
        <div key={row.title} data-end-slot-row={row.title} {...stylex.props(styles.row)}>
          <span {...stylex.props(styles.title)}>{row.title}</span>
          <SidebarRowEndSlot
            hasUnreadMessages={row.unread}
            restIcon={
              <span {...stylex.props(styles.marks)}>
                <SessionRowWorktreeIndicator isWorktree={row.worktree} atEnd={!row.pr} />
                {row.pr ? <SessionPrIcon compact prStatus="open" /> : null}
              </span>
            }
          />
        </div>
      ))}
    </div>
  );
}

const meta = {
  title: 'Sidebar/Row End Slot',
  render: () => <Rows />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** Every row's last mark (PR, worktree or status) shares one trailing column. */
export const TrailingColumn: Story = {};
