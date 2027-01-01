import type { BotCollabRequestDoc, BotId, SessionId } from '@lody/shared';
import type { Meta, StoryObj } from '@storybook/react';
import * as stylex from '@stylexjs/stylex';
import { fn } from 'storybook/test';
import { useState } from 'react';
import {
  BotCollabMultipleTargetsHint,
  BotCollabSendModeBanner,
} from '@/components/bot/bot-collab-send-bar';
import type { ColleagueSendMode } from '@/components/bot/bot-collab-request-send';
import { BotCollabIncomingRequestCard } from '@/components/bot/bot-collab-approval-banner';
import { ColleagueConversationView } from '@/components/bot/colleague-bot-chat';
import { buildColleagueTimeline } from '@/components/bot/colleague-chat-model';

const styles = stylex.create({
  page: { height: '100vh', display: 'flex', flexDirection: 'column' },
  narrow: { width: 380 },
  bars: { display: 'flex', flexDirection: 'column', gap: 16, padding: 24, maxWidth: 720 },
});

const ME = 'user-me';
const ALICE = 'user-alice';
const START = Date.parse('2026-12-31T09:00:00Z');

const doc = (index: number, mine: boolean, extra: object): BotCollabRequestDoc =>
  ({
    v: 1,
    id: `req_${index}`,
    toBotId: (mine ? 'bot-alice' : 'bot-me') as BotId,
    toOwnerUserId: mine ? ALICE : ME,
    toBotName: 'Atlas',
    fromUserId: mine ? ME : ALICE,
    fromUserName: mine ? 'Me' : 'Alice',
    fromSessionId: 'session' as SessionId,
    createdAt: START + index * 60_000,
    updatedAt: START + index * 60_000,
    ...extra,
  }) as BotCollabRequestDoc;

const conversation = [
  doc(1, true, {
    prompt: 'Which day are we shipping 0.128?',
    status: 'completed',
    completedAt: START + 90_000,
    replyText: 'Thursday. The **release notes** are due the day before.',
  }),
  doc(2, false, {
    kind: 'notify',
    prompt: 'The staging freeze starts at 4 PM.',
    status: 'completed',
    completedAt: START + 130_000,
  }),
  doc(3, true, {
    prompt: 'Can you send me the test environment address?',
    status: 'completed',
    reviewBeforeSend: true,
    completedAt: START + 400_000,
    replyText: 'It is in section two of the deployment guide.',
  }),
  doc(4, true, {
    prompt: 'And the login for it?',
    status: 'rejected',
    rejectionReason: 'Ask Bob, he owns those accounts.',
    completedAt: START + 420_000,
  }),
  doc(8, true, {
    prompt: 'Summarise the open review comments, please.',
    status: 'running',
    executionSessionId: 'exec',
    decidedAt: START + 500_000,
  }),
  doc(9, false, { prompt: 'What changed in the sync module this week?', status: 'pending' }),
  doc(10, true, { prompt: 'Is the crash fix in this build?', status: 'pending' }),
];

const meta = {
  title: 'Bot/Colleague chat',
  component: ColleagueConversationView,
  parameters: { layout: 'fullscreen' },
  args: {
    entries: buildColleagueTimeline(conversation, ME),
    outbox: [],
    colleagueName: 'Alice',
    renderIncoming: (request) => (
      <BotCollabIncomingRequestCard
        bot={{ id: 'bot-me' } as never}
        request={request}
        requesterName="Alice"
        embedded
      />
    ),
    actions: {
      isCancelling: () => false,
      onCancel: fn(),
      onResend: fn(),
      onRetryOutbox: fn(),
      onRemoveOutbox: fn(),
    },
  },
  render: (args) => (
    <div {...stylex.props(styles.page)}>
      <ColleagueConversationView {...args} />
    </div>
  ),
} satisfies Meta<typeof ColleagueConversationView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Conversation: Story = {};

export const Empty: Story = { args: { entries: [] } };

export const FailedMessages: Story = {
  args: {
    entries: buildColleagueTimeline(
      [
        doc(1, true, {
          prompt: 'Check the nightly build log.',
          status: 'failed',
          error: 'diagnostic',
          errorCode: 'generation_failed',
          completedAt: START + 90_000,
        }),
      ],
      ME
    ),
    outbox: [
      {
        id: 'sending',
        kind: 'request',
        text: 'Here is the trace.',
        attachments: [],
        state: 'sending',
      },
      {
        id: 'failed',
        kind: 'request',
        text: 'And the full log.',
        attachments: [],
        state: 'failed',
        error: 'network unavailable',
      },
    ],
  },
};

export const Narrow: Story = {
  render: (args) => (
    <div {...stylex.props(styles.page, styles.narrow)}>
      <ColleagueConversationView {...args} />
    </div>
  ),
};

function SendBars() {
  const [mode, setMode] = useState<ColleagueSendMode>('notify');
  return (
    <div {...stylex.props(styles.bars)}>
      <BotCollabSendModeBanner targetName="Alice" mode={mode} onChange={setMode} />
      <BotCollabSendModeBanner
        targetName="Alice"
        mode="request"
        modes={['request', 'notify']}
        willAttachText
        onChange={fn()}
      />
      <BotCollabMultipleTargetsHint />
    </div>
  );
}

export const SendModes: Story = { render: () => <SendBars /> };
