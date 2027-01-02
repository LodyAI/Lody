import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { MessageContent, SessionId } from '@lody/shared';
import { FileCode2 } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import type { ConversationFontSize } from '@/atoms/settings';
import { ImageGroupBubble, MarkdownBlock, SessionFileGroup } from '@/components/ai-gui/view';
import { getBotMessageSearchBlockId } from '@/lib/session-chat-search';
import { buildRefDisplayLabels, parseBotMessageRefSegments } from './bot-message-refs';

const styles = stylex.create({
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
  },
  inlineFlow: {
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    gap: space[1.5],
  },
  inlineMarkdown: {
    display: 'inline',
  },
  refChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    maxWidth: '100%',
    paddingBlock: 2,
    paddingInline: space[2],
    borderRadius: radius.small,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
    color: colors.label,
    fontSize: text.footnoteSize,
    lineHeight: 1.3,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    cursor: 'pointer',
  },
  refChipStatic: {
    cursor: 'default',
  },
  refChipText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  snippetCard: {
    display: 'flex',
    flexDirection: 'column',
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
    overflow: 'hidden',
  },
  snippetHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingBlock: space[1.5],
    paddingInline: space[2],
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  },
  snippetButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    padding: 0,
    cursor: 'pointer',
    textAlign: 'left',
  },
  snippetCode: {
    margin: 0,
    paddingBlock: space[2],
    paddingInline: space[2],
    fontSize: text.footnoteSize,
    lineHeight: 1.45,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    color: colors.label,
    overflowX: 'auto',
    whiteSpace: 'pre',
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
  const segments = useMemo(() => parseBotMessageRefSegments(content.body), [content.body]);
  const refLabels = useMemo(() => buildRefDisplayLabels(segments), [segments]);
  const searchBlockId = getBotMessageSearchBlockId(messageId, itemIndex);

  const hasBlockMarkdown = useMemo(
    () =>
      segments.some(
        (s) =>
          s.kind === 'markdown' &&
          (/\r?\n/.test(s.text) || /^\s*(?:#|\*|-|\d+\.|>|```)/.test(s.text))
      ),
    [segments]
  );

  return (
    <div {...stylex.props(styles.body, xstyle)}>
      {leading}
      {content.body.trim().length > 0 ? (
        segments.some((s) => s.kind === 'ref_file') &&
        !segments.some((s) => s.kind === 'ref_snippet') &&
        !hasBlockMarkdown ? (
          <div {...stylex.props(styles.inlineFlow)}>
            {segments.map((segment, index) => {
              if (segment.kind === 'markdown') {
                if (!segment.text.trim()) return null;
                return (
                  <span key={`md-${index}`} {...stylex.props(styles.inlineMarkdown)}>
                    <MarkdownBlock
                      text={segment.text}
                      size={size}
                      isStreaming={false}
                      onFilePathClick={onFilePathClick}
                      searchBlockId={index === 0 ? searchBlockId : undefined}
                    />
                  </span>
                );
              }
              if (segment.kind !== 'ref_file') return null;
              const displayPath = refLabels.get(segment.path) ?? segment.path;
              const label = segment.label
                ? segment.label
                : segment.lines
                  ? `${displayPath}:${segment.lines}`
                  : displayPath;
              const target = segment.lines ? `${segment.path}:${segment.lines}` : segment.path;
              return onFilePathClick ? (
                <button
                  key={`ref-${index}`}
                  type="button"
                  data-bot-ref-file={target}
                  onClick={() => onFilePathClick(target)}
                  {...stylex.props(styles.refChip)}
                >
                  <FileCode2 size={12} aria-hidden="true" />
                  <span {...stylex.props(styles.refChipText)}>{label}</span>
                </button>
              ) : (
                <span
                  key={`ref-${index}`}
                  data-bot-ref-file={target}
                  {...stylex.props(styles.refChip, styles.refChipStatic)}
                >
                  <FileCode2 size={12} aria-hidden="true" />
                  <span {...stylex.props(styles.refChipText)}>{label}</span>
                </span>
              );
            })}
          </div>
        ) : (
          segments.map((segment, index) => {
            if (segment.kind === 'markdown') {
              if (!segment.text.trim()) return null;
              return (
                <MarkdownBlock
                  key={`md-${index}`}
                  text={segment.text}
                  size={size}
                  isStreaming={false}
                  onFilePathClick={onFilePathClick}
                  searchBlockId={index === 0 ? searchBlockId : undefined}
                />
              );
            }
            const displayPath = refLabels.get(segment.path) ?? segment.path;
            const label =
              segment.kind === 'ref_file' && segment.label
                ? segment.label
                : segment.lines
                  ? `${displayPath}:${segment.lines}`
                  : displayPath;
            const target = segment.lines ? `${segment.path}:${segment.lines}` : segment.path;
            if (segment.kind === 'ref_file') {
              return onFilePathClick ? (
                <button
                  key={`ref-${index}`}
                  type="button"
                  data-bot-ref-file={target}
                  onClick={() => onFilePathClick(target)}
                  {...stylex.props(styles.refChip)}
                >
                  <FileCode2 size={12} aria-hidden="true" />
                  <span {...stylex.props(styles.refChipText)}>{label}</span>
                </button>
              ) : (
                <span
                  key={`ref-${index}`}
                  data-bot-ref-file={target}
                  {...stylex.props(styles.refChip, styles.refChipStatic)}
                >
                  <FileCode2 size={12} aria-hidden="true" />
                  <span {...stylex.props(styles.refChipText)}>{label}</span>
                </span>
              );
            }
            return (
              <div
                key={`snip-${index}`}
                data-bot-ref-snippet={target}
                {...stylex.props(styles.snippetCard)}
              >
                <div {...stylex.props(styles.snippetHeader)}>
                  {onFilePathClick ? (
                    <button
                      type="button"
                      onClick={() => onFilePathClick(target)}
                      {...stylex.props(styles.snippetButton)}
                    >
                      <FileCode2 size={12} aria-hidden="true" />
                      <span>{label}</span>
                    </button>
                  ) : (
                    <>
                      <FileCode2 size={12} aria-hidden="true" />
                      <span>{label}</span>
                    </>
                  )}
                </div>
                <pre {...stylex.props(styles.snippetCode)}>{segment.code}</pre>
              </div>
            );
          })
        )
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
