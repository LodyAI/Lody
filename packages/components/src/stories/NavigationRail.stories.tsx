import type { Meta, StoryObj } from '@storybook/react';
import { CalendarDays, GitPullRequest, ListTodo, MessagesSquare } from 'lucide-react';
import { LodyBotIcon } from '@/components/bot/bot-icon-svg';
import { BotNavigationList, type BotNavigationItem } from '@/components/bot/bot-navigation-list';
import { NavigationRail } from '@/components/navigation-rail';

const bot = (id: string, name: string, fields: Partial<BotNavigationItem> = {}) => ({
  id,
  name,
  conversations: [],
  ...fields,
});

const primary = bot('atlas', 'Atlas', {
  badgeCount: 3,
  conversations: [
    { id: 'a', title: 'Fix offline message retries', bucket: 'needsYou' },
    { id: 'b', title: 'Draft the 0.126 release notes', bucket: 'working' },
    { id: 'c', title: 'Audit stale feature flags', bucket: 'review' },
    { id: 'd', title: 'Rename the export command', bucket: 'accepted' },
  ],
});

function Scene({
  page = false,
  ...list
}: {
  page?: boolean;
  primary: BotNavigationItem | null;
  personal: BotNavigationItem[];
  team: BotNavigationItem[];
}) {
  const noop = () => {};
  return (
    <div style={{ display: 'flex', height: 560, background: 'hsl(var(--sidebar))' }}>
      <NavigationRail
        sections={[
          {
            id: 'bot',
            label: 'Bot',
            icon: <LodyBotIcon width={18} height={18} strokeWidth={1.5} />,
            state: page ? 'source' : 'current',
            badge: 3,
          },
          {
            id: 'session',
            label: 'Sessions',
            icon: <MessagesSquare size={18} strokeWidth={1.5} />,
          },
        ]}
        pages={[
          {
            id: 'today',
            label: 'Today',
            icon: <CalendarDays size={18} strokeWidth={1.5} />,
            state: page ? 'current' : undefined,
          },
          {
            id: 'prs',
            label: 'Pull Requests',
            icon: <GitPullRequest size={18} strokeWidth={1.5} />,
          },
          { id: 'schedules', label: 'Schedules', icon: <ListTodo size={18} strokeWidth={1.5} /> },
        ]}
      />
      <div style={{ width: 280, padding: 8 }}>
        <BotNavigationList
          {...list}
          selectedBotId={page ? null : 'atlas'}
          showConversations={page}
          onSelectBot={noop}
          onEditBot={noop}
          onOpenConversation={noop}
          onCreatePrimary={noop}
          onCreateBot={noop}
        />
      </div>
    </div>
  );
}

const meta = {
  title: 'Components/NavigationRail',
  component: Scene,
  parameters: { layout: 'fullscreen' },
  args: {
    primary,
    personal: [bot('release', 'Release Bot', { canManage: true })],
    team: [bot('triage', 'Triage Bot', { ownerLabel: 'Alice', badgeCount: 120 })],
  },
} satisfies Meta<typeof Scene>;

export default meta;
type Story = StoryObj<typeof meta>;

export const BotPage: Story = {};

/** On Today the list stays, and each Bot lists its conversations so they can be dragged. */
export const BesideToday: Story = { args: { page: true } };

export const OnlyPrimaryBot: Story = { args: { personal: [], team: [] } };

export const NoBots: Story = { args: { primary: null, personal: [], team: [] } };
