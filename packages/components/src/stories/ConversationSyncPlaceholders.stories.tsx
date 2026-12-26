import type { Meta, StoryObj } from '@storybook/react';
import {
  ConversationLoadFailed,
  ConversationSkeleton,
} from '@/components/ai-gui/conversation-sync-placeholders';

const meta = {
  title: 'Sessions/ConversationSyncPlaceholders',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Loading: Story = { render: () => <ConversationSkeleton /> };

export const LoadFailed: Story = {
  render: () => (
    <ConversationLoadFailed onRetry={() => new Promise((resolve) => setTimeout(resolve, 1500))} />
  ),
};
