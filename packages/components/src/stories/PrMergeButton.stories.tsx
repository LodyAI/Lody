import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';
import { fn } from 'storybook/test';
import type { GitHubMergeMethod } from '@lody/shared';
import { PrMergeButton } from '@/components/sessions/pr-merge-button';

const onMergeAction = fn();
const onSelectConflictMethod = fn();

const styles = stylex.create({
  grid: {
    display: 'grid',
    gap: '20px',
    padding: '24px',
  },
  row: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '16px',
  },
  label: {
    width: '130px',
    fontSize: '12px',
    color: 'hsl(var(--muted-foreground) / 1)',
  },
});

function AllMergeButtonStates() {
  const [method, setMethod] = useState<GitHubMergeMethod>('squash');
  return (
    <div {...stylex.props(styles.grid)}>
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(styles.label)}>Ready (primary)</span>
        <PrMergeButton
          method={method}
          onSelectMethod={setMethod}
          onMerge={onMergeAction}
          tone="ready"
        />
      </div>
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(styles.label)}>Disabled (ready)</span>
        <PrMergeButton
          method={method}
          onSelectMethod={setMethod}
          onMerge={onMergeAction}
          tone="ready"
          disabled
        />
      </div>
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(styles.label)}>Conflict / neutral</span>
        <PrMergeButton
          method="merge"
          onSelectMethod={onSelectConflictMethod}
          onMerge={onMergeAction}
          tone="conflict"
          disabled
        />
      </div>
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(styles.label)}>Merging…</span>
        <PrMergeButton
          method={method}
          onSelectMethod={setMethod}
          onMerge={onMergeAction}
          isMerging
        />
      </div>
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(styles.label)}>Auto-merge</span>
        <PrMergeButton
          method={method}
          mode="auto-merge"
          onSelectMethod={setMethod}
          onMerge={onMergeAction}
        />
      </div>
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(styles.label)}>Merge queue</span>
        <PrMergeButton
          method={method}
          mode="merge-queue"
          onSelectMethod={setMethod}
          onMerge={onMergeAction}
        />
      </div>
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(styles.label)}>Compact (info bar)</span>
        <PrMergeButton method={method} onSelectMethod={setMethod} onMerge={onMergeAction} compact />
        <PrMergeButton
          method={method}
          onSelectMethod={setMethod}
          onMerge={onMergeAction}
          compact
          disabled
        />
      </div>
    </div>
  );
}

const meta = {
  title: 'Sessions/PrMergeButton',
  component: PrMergeButton,
  parameters: { layout: 'centered' },
} satisfies Meta<typeof PrMergeButton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AllStates: Story = {
  args: { method: 'squash' },
  render: () => <AllMergeButtonStates />,
};
