import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import type { BotConnectionDoc, SessionMeta } from '@lody/shared';
import { fn } from 'storybook/test';
import { BotChannelConversations } from '@/components/bot/bot-channel-conversations';

const NOW = new Date();

const conversation = (id: string, connectionId: string, title: string, minutes: number) =>
  ({
    id,
    title,
    userId: 'user-1',
    machineId: 'machine-1',
    createdAt: new Date(NOW.getTime() - 86_400_000).toISOString(),
    lastMessageAt: NOW.getTime() - minutes * 60_000,
    lastReadAt: NOW.getTime() - 5 * 60_000,
    bot: {
      version: 1,
      botId: 'atlas',
      contextKind: 'channel',
      contextKey: `channel:${connectionId}:${id}`,
    },
  }) as unknown as SessionMeta;

const meta = {
  title: 'Bot/ChannelConversations',
  component: BotChannelConversations,
  args: {
    now: NOW,
    onOpenSession: fn(),
    connections: [
      { id: 'discord-1', pluginId: 'discord', title: 'Community server' },
      { id: 'feishu-1', pluginId: 'feishu', title: 'Support team' },
    ] as unknown as BotConnectionDoc[],
    conversations: [
      conversation('feedback', 'discord-1', 'Discord Group · feedback', 1),
      conversation('direct', 'feishu-1', 'Feishu DM · Mo', 130),
      // Its channel was disconnected; the conversation stays reachable.
      conversation('ideas', 'removed', 'Discord Group · ideas', 1500),
    ],
  },
  render: (args) => (
    <div {...stylex.props(styles.panel)}>
      <BotChannelConversations {...args} />
    </div>
  ),
} satisfies Meta<typeof BotChannelConversations>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const styles = stylex.create({ panel: { maxWidth: 420, padding: 16 } });
