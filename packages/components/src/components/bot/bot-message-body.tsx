import * as stylex from '@stylexjs/stylex';
import type { MessageContent, SessionId } from '@lody/shared';
import type { ReactNode } from 'react';
import type { ConversationFontSize } from '@/atoms/settings';
import { ImageGroupBubble, MarkdownBlock, SessionFileGroup } from '@/components/ai-gui/view';
import { getBotMessageSearchBlockId } from '@/lib/session-chat-search';

const styles = stylex.create({
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
  },
});

export function BotMessageBody({
  content,
  sessionId,
  messageId,
  itemIndex,
  size,
  onFilePathClick,
  leading,
  xstyle,
}: {
  content: Pick<Extract<MessageContent, { type: 'bot_message' }>, 'body' | 'images' | 'files'>;
  sessionId: SessionId;
  messageId: string;
  itemIndex: number;
  size?: ConversationFontSize;
  onFilePathClick?: (filePath: string) => void;
  leading?: ReactNode;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    <div {...stylex.props(styles.body, xstyle)}>
      {leading}
      {content.body.trim().length > 0 ? (
        <MarkdownBlock
          text={content.body}
          size={size}
          isStreaming={false}
          onFilePathClick={onFilePathClick}
          searchBlockId={getBotMessageSearchBlockId(messageId, itemIndex)}
        />
      ) : null}
      {content.images?.length ? (
        <ImageGroupBubble
          content={{ type: 'image_group', images: content.images }}
          sessionId={sessionId}
          messageId={messageId}
          itemIndex={itemIndex}
          align="start"
        />
      ) : null}
      {content.files?.length ? (
        <SessionFileGroup files={content.files} sessionId={sessionId} align="start" />
      ) : null}
    </div>
  );
}
