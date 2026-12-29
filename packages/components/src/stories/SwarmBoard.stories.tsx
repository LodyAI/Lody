import type { Meta, StoryObj } from '@storybook/react';
import { SwarmView } from '@/components/sessions/swarm-board';

const meta = {
  title: 'Sessions/Swarm board',
  component: SwarmView,
  args: { failed: false, onClose: () => {} },
} satisfies Meta<typeof SwarmView>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Active: Story = {
  args: {
    board: {
      title: 'Review a release',
      truncated: false,
      members: ['coordinator', 'review', 'test', 'verify'].map((name, i) => ({
        name,
        role: i ? 'worker' : 'coordinator',
        state: i === 2 ? 'working' : 'waiting',
        model: 'Gemini',
        tool: i === 2 ? 'run_command' : '',
        lastRead: 1,
        steps: i + 1,
        failed: false,
      })),
      posts: [
        {
          seq: 1,
          agent: 'coordinator',
          time: '09:03',
          text: '@review @test Check the release.',
        },
        { seq: 2, agent: 'review', time: '09:04', text: '@verify Ready to review.' },
      ],
    },
  },
};
export const Empty: Story = { args: { board: null } };
export const Reconnecting: Story = { args: { ...Active.args, failed: true } };
