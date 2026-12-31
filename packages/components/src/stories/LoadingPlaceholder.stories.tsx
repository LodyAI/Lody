import type { Meta, StoryObj } from '@storybook/react';

import { LoadingPlaceholder } from '@/components/loading-placeholder';

const meta = {
  title: 'Components/LoadingPlaceholder',
  component: LoadingPlaceholder,
  parameters: {
    layout: 'fullscreen',
  },
  tags: ['autodocs'],
} satisfies Meta<typeof LoadingPlaceholder>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: {
    title: 'Loading',
  },
};

export const WithDescription: Story = {
  args: {
    title: 'Loading workspace',
    description: 'Fetching your workspace list.',
  },
};

export const AuthFlow: Story = {
  args: {
    title: 'Preparing your account',
    description: 'Finishing sign-in so we can link your email.',
  },
};

/** Boot/auth gates continue the window's first frame; the copy fades in late. */
export const Boot: Story = {
  args: {
    variant: 'boot',
    title: 'Starting local workspace',
    description: 'Waiting for the local runtime.',
  },
};

/** Session pane reconnecting state keeps a calm loading surface instead of flashing 404. */
export const ContentReconnecting: Story = {
  args: {
    variant: 'content',
    title: 'Reconnecting…',
    description: 'Waiting for the workspace connection before loading this session.',
  },
  decorators: [
    (Story) => (
      <div style={{ height: '100vh' }}>
        <Story />
      </div>
    ),
  ],
};
