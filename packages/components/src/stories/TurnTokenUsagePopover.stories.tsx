import * as stylex from '@stylexjs/stylex';
/**
 * The turn details popover (ⓘ in a finished assistant turn's footer) with the
 * per-turn token section, including average output speed (TPS) and the
 * cost-estimate row: compact product-language units, exact values on hover.
 */
import type { Meta, StoryObj } from '@storybook/react';
import type { SessionHistoryParsed, SessionId } from '@lody/shared';
import type { ChatStreamItem, SessionChatStreamViewProps } from '@/components/ai-gui/view';
import { MessageRowView, SessionChatStreamView } from '@/components/ai-gui/view';
const storyLayout = stylex.create({
  frame: {
    height: '520px',
    width: '100%',
    'background-color': 'hsl(var(--background) / 1)',
  },
});

const meta = {
  title: 'Sessions/TurnTokenUsagePopover',
  component: SessionChatStreamView,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof SessionChatStreamView>;

export default meta;
type Story = StoryObj<typeof meta>;

const sessionId = 'session-turn-token-usage-storybook' as SessionId;

const renderMessageRow: SessionChatStreamViewProps['renderMessageRow'] = ({
  message,
  sessionId: storySessionId,
}) => <MessageRowView message={message} sessionId={storySessionId} />;

const finishedTurn: SessionHistoryParsed = {
  id: 'token-usage-assistant',
  role: 'assistant',
  timestamp: '2026-09-25T09:00:00.000Z',
  endedAt: Date.parse('2026-09-25T09:01:12.000Z'),
  read: true,
  finished: true,
  modelInfo: { modelId: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  inputConfig: { modeId: 'default', configOptionValues: { effort: 'high' } },
  tokenUsage: {
    inputTokens: 1_234,
    outputTokens: 8_640,
    cacheReadInputTokens: 1_482_310,
    cacheCreationInputTokens: 36_904,
    reasoningOutputTokens: 2_112,
    costUSD: 0.0182,
  },
  // The checks overlap for 8s. They occupy 24s of the 72s turn, leaving
  // 48s for 10,752 output tokens (224 tok/s).
  items: [
    {
      type: 'tool_call',
      toolCallId: 'tests',
      title: 'Run tests',
      kind: 'execute',
      status: 'completed',
      startedAtMs: Date.parse('2026-09-25T09:00:10.000Z'),
      endedAtMs: Date.parse('2026-09-25T09:00:30.000Z'),
    },
    {
      type: 'tool_call',
      toolCallId: 'types',
      title: 'Check types',
      kind: 'execute',
      status: 'completed',
      startedAtMs: Date.parse('2026-09-25T09:00:22.000Z'),
      endedAtMs: Date.parse('2026-09-25T09:00:34.000Z'),
    },
    { type: 'text', text: '已修复 resume 后的重复计数，并补上了回归测试。' },
  ],
};

const items: ChatStreamItem[] = [
  { type: 'message', sessionId, message: finishedTurn, turnIndex: 0 } as const,
];

const render = () => (
  <div {...stylex.props(storyLayout.frame)}>
    <SessionChatStreamView
      items={items}
      sessionId={sessionId}
      renderMessageRow={renderMessageRow}
      lastAssistantMessageId={finishedTurn.id}
      lastCompletedAssistantMessageId={finishedTurn.id}
    />
  </div>
);

export const English: Story = {
  args: { sessionId, items, renderMessageRow },
  globals: { theme: 'dark', locale: 'en' },
  render,
};

const longModelTurn: SessionHistoryParsed = {
  ...finishedTurn,
  id: 'long-model-assistant',
  modelInfo: {
    modelId: 'magpie/deepseek/deepseek-flash-latest-2026-08',
    name: 'magpie/deepseek/deepseek-flash-latest-2026-08',
  },
  inputConfig: {
    modeId: 'agent-full-access',
    configOptionValues: {
      thought_level: 'off',
      'behavior:prompt_suggestion': true,
      permission_mode: 'agent-full-access',
    },
  },
  tokenUsage: undefined,
};

const longModelItems: ChatStreamItem[] = [
  { type: 'message', sessionId, message: longModelTurn, turnIndex: 0 } as const,
];

export const LongModelName: Story = {
  args: { sessionId, items: longModelItems, renderMessageRow },
  globals: { theme: 'light', locale: 'zh_CN' },
  render: () => (
    <div {...stylex.props(storyLayout.frame)}>
      <SessionChatStreamView
        items={longModelItems}
        sessionId={sessionId}
        renderMessageRow={renderMessageRow}
        lastAssistantMessageId={longModelTurn.id}
        lastCompletedAssistantMessageId={longModelTurn.id}
      />
    </div>
  ),
};

export const Chinese: Story = {
  args: { sessionId, items, renderMessageRow },
  globals: { theme: 'dark', locale: 'zh_CN' },
  render,
};
