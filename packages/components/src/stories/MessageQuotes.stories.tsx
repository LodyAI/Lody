import type { Meta, StoryObj } from '@storybook/react';
import { useEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import { applyTextRewrites, reanchorMessageTextSpansForTrim, type SessionId } from '@lody/shared';
import type { CombinedMentionTextareaHandle } from '@/components/mentions/combined-mention-textarea';
import { Dialog } from '@/ui/dialog';
import { ChatComposer } from '@/components/chat/chat-composer';
import { MessageQuoteAction } from '@/components/ai-gui/message-quote-action';
import { formatMessageQuoteExcerpt } from '@/components/ai-gui/message-quote-markdown';
import {
  MessageRowView,
  SessionChatStreamView,
  type ChatStreamItem,
} from '@/components/ai-gui/view';
import { wrapPastedTextChipLabel } from '@/components/mentions/mention-chips';
import {
  buildPastedTextRewrites,
  getPastedTextDraftsAfterInsertion,
  insertPastedTextDraft,
  type PastedTextDraft,
} from '@/lib/pasted-text-draft';
import { SettingsStoryProviders } from './settings-story-shell';
import {
  type ComposerInputElement,
  getComposerSelection,
  getComposerText,
  setComposerSelection,
} from '@/ui/mention/composer-input';

const styles = stylex.create({
  page: {
    height: '100dvh',
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: colors.background,
  },
  stream: { flexGrow: 1, flexShrink: 1, minHeight: 0, display: 'flex', flexDirection: 'column' },
  composer: { padding: space[4], flexShrink: 0 },
});
const sessionId = 'message-quote-story' as SessionId;
const initialItems: ChatStreamItem[] = Array.from({ length: 12 }, (_, index) => ({
  type: 'message',
  sessionId,
  turnIndex: index,
  message: {
    id: `quote-source-${index}`,
    role: 'assistant',
    finished: true,
    timestamp: '2026-11-01T00:00:00Z',
    items: [
      {
        type: 'text',
        text: `Passage ${index}: Keep the reading position stable while selecting text and scrolling.\n\n${index === 11 ? '**Critical** [guide](https://example.com/guide)\n\n- First item\n- Second item' : 'A quote keeps a snapshot. Questions stay beside their corresponding excerpts.'}\n\n\`\`\`ts\nconst stable = true;\n\`\`\``,
      },
      ...(index === 11
        ? [{ type: 'text' as const, text: 'A second rendered passage in the same response.' }]
        : []),
    ],
  },
}));

const liveNarrationItems: ChatStreamItem[] = [
  ...initialItems,
  {
    type: 'message',
    sessionId,
    turnIndex: 12,
    message: {
      id: 'quote-source-live',
      role: 'assistant',
      finished: false,
      timestamp: '2026-11-01T00:01:00Z',
      items: [
        {
          type: 'text',
          text: 'While install runs — checking whether the user customized sidebar width.',
        },
        {
          type: 'tool_call',
          toolCallId: 'live-quote-read-a',
          title: 'Read settings.ts',
          kind: 'read',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'file body' } }],
        },
        {
          type: 'tool_call',
          toolCallId: 'live-quote-read-b',
          title: 'Search sidebar width',
          kind: 'search',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'matches' } }],
        },
        {
          type: 'text',
          text: 'Rows are rendering now. Measuring the geometry the user marked.',
        },
        {
          type: 'tool_call',
          toolCallId: 'live-quote-exec',
          title: 'Measure row geometry',
          kind: 'execute',
          status: 'completed',
          content: [
            { type: 'terminal_command', command: 'measure-rows' },
            {
              type: 'terminal_output',
              stream: 'combined',
              output: 'x=275 x=285',
              exitStatus: { exitCode: 0, signal: null },
            },
          ],
        },
        {
          type: 'text',
          text: 'Reproduced in the fixture: the end-slot centers at x=275 where padding ends at x=285.',
        },
      ],
    },
  },
];

function QuoteHarness({
  reject = false,
  initialValue = 'Explain this passage: ',
  initialQuotes = [],
  initialSentQuotes,
  initiallySelected = false,
  baseItems = initialItems,
}: {
  reject?: boolean;
  initialValue?: string;
  initialQuotes?: string[];
  initialSentQuotes?: string[];
  initiallySelected?: boolean;
  baseItems?: ChatStreamItem[];
}) {
  const [area, setArea] = useState<HTMLDivElement | null>(null);
  const textarea = useRef<ComposerInputElement>(null);
  const mentions = useRef<CombinedMentionTextareaHandle>(null);
  const [initialDraft] = useState(() => {
    let value = initialValue;
    const drafts: PastedTextDraft[] = [];
    for (const text of initialQuotes) {
      const inserted = insertPastedTextDraft({
        currentValue: value,
        pastedText: text,
        displayText: wrapPastedTextChipLabel(`[${formatMessageQuoteExcerpt(text)}]`),
        selectionStart: value.length,
        selectionEnd: value.length,
        kind: 'message_quote',
      });
      if (!inserted) continue;
      value = inserted.nextValue;
      drafts.push(inserted.draft);
    }
    return { value, drafts };
  });
  const caretRef = useRef(initialDraft.value.length);
  const [value, setValue] = useState(initialDraft.value);
  const [drafts, setDrafts] = useState(initialDraft.drafts);
  const [items, setItems] = useState<ChatStreamItem[]>(() => {
    if (!initialSentQuotes?.length) return baseItems;
    let sentValue = 'Sent quotes: ';
    const sentDrafts: PastedTextDraft[] = [];
    for (const text of initialSentQuotes) {
      const inserted = insertPastedTextDraft({
        currentValue: sentValue,
        pastedText: text,
        displayText: wrapPastedTextChipLabel(`[${formatMessageQuoteExcerpt(text)}]`),
        selectionStart: sentValue.length,
        selectionEnd: sentValue.length,
        kind: 'message_quote',
      });
      if (!inserted) continue;
      sentValue = `${inserted.nextValue} `;
      sentDrafts.push(inserted.draft);
    }
    const expanded = applyTextRewrites(sentValue, buildPastedTextRewrites(sentDrafts, sentValue));
    const trimmedText = expanded.text.trim();
    const spans = reanchorMessageTextSpansForTrim(expanded.text, trimmedText, expanded.spans);
    return [
      ...baseItems,
      {
        type: 'message',
        turnIndex: baseItems.length,
        sessionId,
        message: {
          id: 'sent-initial',
          role: 'user',
          timestamp: '2026-11-01T00:00:00Z',
          items: [{ type: 'text', text: trimmedText, spans }],
        },
      },
    ];
  });
  useEffect(() => {
    const input = textarea.current;
    if (!input) return;
    if (initiallySelected) input.focus({ preventScroll: true });
    setComposerSelection(
      input,
      initiallySelected ? 0 : getComposerText(input).length,
      getComposerText(input).length
    );
    const remember = () => {
      caretRef.current = getComposerSelection(input).end;
    };
    const select = () => {
      if (input.ownerDocument.activeElement === input) remember();
    };
    input.addEventListener('blur', remember);
    input.ownerDocument.addEventListener('selectionchange', select);
    return () => {
      input.removeEventListener('blur', remember);
      input.ownerDocument.removeEventListener('selectionchange', select);
    };
  }, []);
  return (
    <div {...stylex.props(styles.page)}>
      <div ref={setArea} {...stylex.props(styles.stream)}>
        <SessionChatStreamView
          sessionId={sessionId}
          items={items}
          renderMessageRow={({ message, sessionId: id }) => (
            <MessageRowView message={message} sessionId={id} />
          )}
        />
      </div>
      <MessageQuoteAction
        root={area}
        enabled
        onQuote={(text) => {
          const caret = caretRef.current;
          const inserted = insertPastedTextDraft({
            currentValue: value,
            pastedText: text,
            displayText: wrapPastedTextChipLabel(`[${formatMessageQuoteExcerpt(text)}]`),
            selectionStart: caret,
            selectionEnd: caret,
            kind: 'message_quote',
          });
          if (!inserted) return false;
          if (
            !mentions.current?.insertExternalMention({
              text: inserted.draft.displayText,
              id: inserted.draft.id,
              at: inserted.draft.start,
            })
          )
            return false;
          caretRef.current = inserted.draft.end;
          setDrafts((current) =>
            getPastedTextDraftsAfterInsertion({
              drafts: current,
              draft: inserted.draft,
              editStart: inserted.draft.start,
              editEnd: inserted.draft.start,
            })
          );
          requestAnimationFrame(() => {
            textarea.current?.focus({ preventScroll: true });
            setComposerSelection(textarea.current, inserted.draft.end, inserted.draft.end);
          });
          return true;
        }}
      />
      <div {...stylex.props(styles.composer)}>
        <ChatComposer
          variant="session"
          autoResize
          maxRows={11}
          mentionActionsRef={mentions}
          promptRows={2}
          draftKey="message-quotes"
          promptRef={textarea}
          promptValue={value}
          onPromptChange={setValue}
          pastedTextDrafts={drafts}
          onPastedTextDraftsChange={setDrafts}
          primaryAction={
            <Button
              onClick={() => {
                if (reject) return;
                const expanded = applyTextRewrites(value, buildPastedTextRewrites(drafts, value));
                const text = expanded.text.trim();
                const spans = reanchorMessageTextSpansForTrim(expanded.text, text, expanded.spans);
                setItems((current) => [
                  ...current,
                  {
                    type: 'message',
                    turnIndex: current.length,
                    sessionId,
                    message: {
                      id: `sent-${current.length}`,
                      role: 'user',
                      timestamp: '2026-11-01T00:00:00Z',
                      items: [{ type: 'text', text, spans }],
                    },
                  },
                ]);
                setValue('');
                setDrafts([]);
              }}
            >
              Send
            </Button>
          }
        />
      </div>
    </div>
  );
}

const meta = {
  title: 'Chat/MessageQuotes',
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <SettingsStoryProviders>
        <Story />
      </SettingsStoryProviders>
    ),
  ],
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
export const Inline: Story = { render: () => <QuoteHarness /> };
export const ModalOverSelection: Story = {
  render: () => (
    <Dialog.Root>
      <Dialog.Trigger>Open settings</Dialog.Trigger>
      <QuoteHarness />
      <Dialog.Content noAnimation style={{ width: '90vw', height: '90vh' }}>
        <Dialog.Title>Settings</Dialog.Title>
      </Dialog.Content>
    </Dialog.Root>
  ),
};
export const Rejected: Story = { render: () => <QuoteHarness reject /> };

export const CaretAndGrowth: Story = {
  render: () => (
    <QuoteHarness
      initialValue={'Before the quote\n\nAfter the quote\n' + 'Existing draft line\n'.repeat(4)}
    />
  ),
};
export const ScrollableDraft: Story = {
  render: () => <QuoteHarness initialValue={'Existing draft line\n'.repeat(18)} />,
};

export const MultipleQuotes: Story = {
  render: () => (
    <QuoteHarness
      initialValue={'Existing draft line\n'}
      initialQuotes={[
        'Keep the reading position stable.',
        'A quote keeps a snapshot of the selected passage.',
        '多个引用之间留出间距，继续在正文中提问。',
      ]}
    />
  ),
};

export const QuoteSelection: Story = {
  render: () => (
    <QuoteHarness initialValue="Before " initialQuotes={['Selecting text and scrolling']} />
  ),
};

export const LiveNarration: Story = {
  render: () => <QuoteHarness baseItems={liveNarrationItems} />,
};

export const SelectedQuote: Story = {
  render: () => (
    <QuoteHarness
      initialValue=""
      initialQuotes={['Selecting text and scrolling']}
      initiallySelected
    />
  ),
};

export const LineStartQuote: Story = {
  render: () => (
    <QuoteHarness
      initialValue={'Previous line\n'}
      initialQuotes={['A quote at the start of the next line']}
    />
  ),
};

const MARKDOWN_QUOTE_SAMPLES = [
  '| Feature | Status |\n| --- | --- |\n| Table cell content | Ready |',
  '2. Second numbered list item with extra explanation that should not cut words',
  'Keep the reading position stable while selecting text and scrolling.',
  'supercalifragilisticexpialidociouslongunbreakabletoken',
];

export const MarkdownAndTruncation: Story = {
  render: () => (
    <QuoteHarness
      initialValue="Compare "
      initialQuotes={MARKDOWN_QUOTE_SAMPLES}
      initialSentQuotes={MARKDOWN_QUOTE_SAMPLES}
    />
  ),
};
