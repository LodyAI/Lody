import * as stylex from '@stylexjs/stylex';
import { DEFAULT_BOT_NAME, type CoordinatorReplyRef } from '@lody/shared';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Check, CheckCheck, ChevronRight, Copy, MessageSquareText, Reply, X } from 'lucide-react';
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { writeTextToClipboard } from '@/lib/clipboard';
import { Tooltip } from '@/ui/armed-overlays';
import { useCoordinatorConversation } from './coordinator-conversation';

const QUOTE_BAR = `color-mix(in oklab, transparent, ${colors.accent} 70%)`;

const styles = stylex.create({
  composerBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    paddingBlock: space[1.5],
    paddingInlineStart: space[2],
    paddingInlineEnd: space[1.5],
    marginBottom: space[1.5],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
  },
  composerBannerMain: {
    display: 'flex',
    alignItems: 'stretch',
    gap: space[2],
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    flex: 1,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    textAlign: 'left',
    color: colors.label,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    cursor: 'pointer',
  },
  composerBannerInteractive: {
    opacity: { default: 1, ':hover': 0.85 },
  },
  composerBannerStatic: {
    cursor: 'default',
  },
  composerBannerAuthor: {
    flexShrink: 0,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  composerBannerPreview: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.tertiaryLabel,
  },
  composerBannerClose: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: 22,
    height: 22,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },

  inlineQuote: {
    display: 'flex',
    alignItems: 'stretch',
    gap: space[2],
    minWidth: 0,
    maxWidth: 'min(100%, 28rem)',
    margin: 0,
    paddingBlock: 1,
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    textAlign: 'start',
    cursor: 'pointer',
  },
  inlineQuoteStatic: {
    cursor: 'default',
  },
  quoteBar: {
    width: 2,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: {
      default: QUOTE_BAR,
      [stylex.when.ancestor(':hover')]: colors.accent,
    },
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  quoteBody: {
    display: 'flex',
    alignItems: 'baseline',
    gap: 4,
    minWidth: 0,
    overflow: 'hidden',
  },
  inlineQuoteAuthor: {
    flexShrink: 0,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  inlineQuoteText: {
    flex: '0 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: {
      default: colors.tertiaryLabel,
      [stylex.when.ancestor(':hover')]: colors.secondaryLabel,
    },
    transitionProperty: 'color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  inlineQuoteChevron: {
    flexShrink: 0,
    alignSelf: 'center',
    color: colors.tertiaryLabel,
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover')]: 1,
    },
    transitionProperty: 'opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },

  sidePill: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    height: 28,
    marginTop: 4,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.popover,
    overflow: 'hidden',
    opacity: {
      default: 0,
      ':focus-within': 1,
    },
    pointerEvents: {
      default: 'none',
      ':focus-within': 'auto',
    },
    transitionProperty: 'opacity, transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  sidePillVisible: {
    opacity: 1,
    pointerEvents: 'auto',
  },
  sideCellBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 30,
    height: '100%',
    padding: 0,
    borderWidth: 0,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  sideCellCopied: {
    color: colors.success,
  },
  sideCellReadActive: {
    color: colors.accent,
  },
  sideDivider: {
    width: 1,
    height: 14,
    flexShrink: 0,
    backgroundColor: colors.separator,
  },

  threadCountPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: 22,
    paddingBlock: 0,
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.accent,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
  },
});

export function CoordinatorComposerReplyBanner({
  reply,
  botName,
  onClear,
  onOpenThread,
}: {
  reply: CoordinatorReplyRef;
  botName?: string | null;
  onClear?: () => void;
  onOpenThread?: (threadRootId: string, previewHint?: string) => void;
}) {
  const { t } = useTranslation();
  const coordinator = useCoordinatorConversation();
  const resolvedBotName = botName?.trim() || coordinator?.botName || DEFAULT_BOT_NAME;
  const authorLabel =
    reply.author === 'coordinator'
      ? t('projectMode.reply.replyingToCoordinator', 'Replying to {{name}}', {
          name: resolvedBotName,
        })
      : t('projectMode.reply.replyingToYou', 'Replying to you');

  return (
    <div {...stylex.props(styles.composerBanner)} data-coordinator-reply-banner="">
      <button
        type="button"
        disabled={!onOpenThread}
        onClick={() => onOpenThread?.(reply.threadRootId, reply.previewText)}
        {...stylex.props(
          styles.composerBannerMain,
          onOpenThread ? styles.composerBannerInteractive : styles.composerBannerStatic
        )}
      >
        <span {...stylex.props(styles.quoteBar)} aria-hidden="true" />
        <span {...stylex.props(styles.quoteBody)}>
          <span {...stylex.props(styles.composerBannerAuthor)}>{authorLabel}</span>
          {reply.previewText ? (
            <span {...stylex.props(styles.composerBannerPreview)}>{reply.previewText}</span>
          ) : null}
        </span>
      </button>
      {onClear ? (
        <button
          type="button"
          onClick={onClear}
          aria-label={t('projectMode.reply.clearDraft', 'Cancel reply')}
          title={t('projectMode.reply.clearDraft', 'Cancel reply')}
          {...stylex.props(styles.composerBannerClose)}
        >
          <X size={13} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export function CoordinatorInlineQuoteChip({
  replyTo,
  botName,
  onOpenThread,
}: {
  replyTo: CoordinatorReplyRef;
  botName?: string | null;
  onOpenThread?: (threadRootId: string, previewHint?: string) => void;
}) {
  const { t } = useTranslation();
  const coordinator = useCoordinatorConversation();
  const resolvedBotName = botName?.trim() || coordinator?.botName || DEFAULT_BOT_NAME;
  const authorName =
    replyTo.author === 'coordinator' ? resolvedBotName : t('projectMode.reply.quotedYou', 'You');
  const interactive = Boolean(onOpenThread);

  return (
    <button
      type="button"
      disabled={!interactive}
      onClick={(event) => {
        event.stopPropagation();
        onOpenThread?.(replyTo.threadRootId, replyTo.previewText);
      }}
      title={
        replyTo.previewText ||
        (interactive ? t('projectMode.reply.openThread', 'Open thread') : undefined)
      }
      data-coordinator-inline-quote=""
      {...stylex.props(
        stylex.defaultMarker(),
        styles.inlineQuote,
        !interactive && styles.inlineQuoteStatic
      )}
    >
      <span {...stylex.props(styles.quoteBar)} aria-hidden="true" />
      <span {...stylex.props(styles.quoteBody)}>
        <span {...stylex.props(styles.inlineQuoteAuthor)}>{authorName}</span>
        <span {...stylex.props(styles.inlineQuoteText)}>{replyTo.previewText || '…'}</span>
      </span>
      {interactive ? (
        <ChevronRight size={12} {...stylex.props(styles.inlineQuoteChevron)} aria-hidden="true" />
      ) : null}
    </button>
  );
}

export function CoordinatorThreadReplyCountPill({
  count,
  onClick,
}: {
  count: number;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  if (count <= 0) return null;
  const label =
    count === 1
      ? t('projectMode.thread.replyCountOne', { count, defaultValue: '{{count}} reply' })
      : t('projectMode.thread.replyCountMany', { count, defaultValue: '{{count}} replies' });
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      data-coordinator-thread-pill=""
      {...stylex.props(styles.threadCountPill)}
    >
      <MessageSquareText size={12} aria-hidden="true" />
      <span>{label}</span>
      <ChevronRight size={12} aria-hidden="true" />
    </button>
  );
}

/**
 * Feishu-style compact segmented action toolbar floating beside a chat bubble on
 * hover, occupying zero vertical height underneath the message.
 */
export function CoordinatorBubbleSideActions({
  copyText,
  isHovered = false,
  alwaysRevealActions = false,
  isRead = false,
  onToggleRead,
  onReply,
}: {
  copyText: string;
  isHovered?: boolean;
  alwaysRevealActions?: boolean;
  isRead?: boolean;
  onToggleRead?: () => void;
  onReply?: () => void;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    []
  );

  const handleCopy = useCallback(async () => {
    if (!copyText.trim()) return;
    const ok = await writeTextToClipboard(copyText);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1600);
  }, [copyText]);

  const hasCopy = copyText.trim().length > 0;
  const items: Array<{
    key: string;
    label: string;
    dataAttr: Record<string, string>;
    isCopied?: boolean;
    isReadActive?: boolean;
    ariaPressed?: boolean;
    icon: ReactNode;
    onClick: () => void;
  }> = [];

  if (onToggleRead) {
    const readLabel = isRead
      ? t('projectMode.reply.markUnread', 'Mark as unread')
      : t('projectMode.reply.markRead', 'Mark as read');
    items.push({
      key: 'toggle-read',
      label: readLabel,
      dataAttr: {
        'data-coordinator-bubble-toggle-read': isRead ? 'read' : 'unread',
      },
      isReadActive: isRead,
      ariaPressed: isRead,
      icon: <CheckCheck size={13.5} aria-hidden="true" />,
      onClick: onToggleRead,
    });
  }
  if (hasCopy) {
    const copyLabel = copied
      ? t('projectMode.reply.copied', 'Copied')
      : t('projectMode.reply.copy', 'Copy');
    items.push({
      key: 'copy',
      label: copyLabel,
      dataAttr: { 'data-coordinator-bubble-copy': '' },
      isCopied: copied,
      icon: copied ? (
        <Check size={13.5} aria-hidden="true" />
      ) : (
        <Copy size={13.5} aria-hidden="true" />
      ),
      onClick: () => {
        void handleCopy();
      },
    });
  }
  if (onReply) {
    const replyLabel = t('projectMode.reply.action', 'Reply');
    items.push({
      key: 'reply',
      label: replyLabel,
      dataAttr: {
        'data-coordinator-bubble-reply': '',
        'data-user-message-reply': '',
      },
      icon: <Reply size={13.5} aria-hidden="true" />,
      onClick: onReply,
    });
  }

  if (items.length === 0) return null;

  return (
    <div
      {...stylex.props(
        styles.sidePill,
        (isHovered || alwaysRevealActions || copied) && styles.sidePillVisible
      )}
      data-coordinator-bubble-actions=""
    >
      {items.map((item, idx) => (
        <Fragment key={item.key}>
          {idx > 0 ? <span {...stylex.props(styles.sideDivider)} aria-hidden="true" /> : null}
          <Tooltip.Provider>
            <Tooltip.Root>
              <Tooltip.Trigger
                delay={300}
                render={
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      item.onClick();
                    }}
                    aria-label={item.label}
                    aria-pressed={item.ariaPressed}
                    {...item.dataAttr}
                    {...stylex.props(
                      styles.sideCellBtn,
                      item.isCopied && styles.sideCellCopied,
                      item.isReadActive && styles.sideCellReadActive
                    )}
                  >
                    {item.icon}
                  </button>
                }
              />
              <Tooltip.Content>{item.label}</Tooltip.Content>
            </Tooltip.Root>
          </Tooltip.Provider>
        </Fragment>
      ))}
    </div>
  );
}
