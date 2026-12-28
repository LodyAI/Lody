import type { Meta, StoryObj } from '@storybook/react';
import * as stylex from '@stylexjs/stylex';
import { fn } from 'storybook/test';
import { ActiveBotDecisionDetailView } from '../inbox/sources/bot-decision-detail-view';

const styles = stylex.create({
  panel: { display: 'flex', flexDirection: 'column', width: 560, height: 500 },
});

const meta = {
  title: 'Inbox/BotDecisionDetail',
  component: ActiveBotDecisionDetailView,
  decorators: [
    (Story) => (
      <div {...stylex.props(styles.panel)}>
        <Story />
      </div>
    ),
  ],
  args: {
    onResolved: fn(),
    onSubmitFeedback: async () => true,
    item: {
      key: 'release',
      turnId: 'turn',
      bubbleId: 'bubble',
      anchorId: 'anchor',
      bubbleBody: Array.from(
        { length: 32 },
        (_, index) => `Change ${index + 1} is ready for review.`
      ).join('\n\n'),
      card: { kind: 'decision', title: 'Review the release', actions: [], linkedTasks: [] },
    },
  },
} satisfies Meta<typeof ActiveBotDecisionDetailView>;

export default meta;
export const LongRequest: StoryObj<typeof meta> = {};
