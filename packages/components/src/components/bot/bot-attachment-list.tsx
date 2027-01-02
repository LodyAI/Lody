import * as stylex from '@stylexjs/stylex';
import type { BotInboxAttachment, SessionId } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { FileText, Image as ImageIcon, Link2 } from 'lucide-react';
import { openExternalUrl } from '@/lib/native-browser';

const styles = stylex.create({
  list: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
    alignItems: 'center',
    minWidth: 0,
  },
  item: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    maxWidth: '100%',
    minHeight: 26,
    paddingBlock: 2,
    paddingInline: space[2],
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    color: colors.label,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    textAlign: 'start',
  },
  clickable: {
    cursor: 'pointer',
    backgroundColor: {
      default: colors.secondaryBackground,
      ':hover': colors.hoverFill,
    },
  },
  label: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  icon: {
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
});

const isSafeHttpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
    );
  } catch {
    return false;
  }
};

function AttachmentIcon({ attachment }: { attachment: BotInboxAttachment }) {
  if (attachment.kind === 'image' || attachment.ref.startsWith('image:')) {
    return <ImageIcon size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
  }
  if (isSafeHttpUrl(attachment.ref)) {
    return <Link2 size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
  }
  return <FileText size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
}

/**
 * Shared compact renderer for Bot card/question/Inbox attachment references.
 * Safe http(s) links open via `onOpenLink` or native browser fallback.
 * Session refs (`image:`/`file:`) become clickable when `onOpenAttachment` is
 * supplied (and optionally constrained by `resolvableRefs`); otherwise they
 * render as quiet non-navigating chips rather than raw machine paths.
 */
export function BotAttachmentList({
  attachments,
  sessionId,
  onOpenLink,
  onOpenAttachment,
  resolvableRefs,
  xstyle,
}: {
  attachments: readonly BotInboxAttachment[];
  sessionId: SessionId;
  onOpenLink?: (href: string, label?: string) => boolean;
  onOpenAttachment?: (attachment: BotInboxAttachment) => boolean;
  resolvableRefs?: ReadonlySet<string>;
  xstyle?: stylex.StyleXStyles;
}) {
  if (attachments.length === 0) return null;
  return (
    <div
      data-bot-attachment-list=""
      data-bot-attachment-session={sessionId}
      {...stylex.props(styles.list, xstyle)}
    >
      {attachments.map((attachment) => {
        const href = isSafeHttpUrl(attachment.ref) ? attachment.ref : null;
        const canOpenRef =
          !href &&
          Boolean(onOpenAttachment) &&
          (!resolvableRefs || resolvableRefs.has(attachment.ref));
        const content = (
          <>
            <AttachmentIcon attachment={attachment} />
            <span {...stylex.props(styles.label)}>{attachment.label}</span>
          </>
        );
        if (!href && !canOpenRef) {
          return (
            <span
              key={attachment.ref}
              data-bot-attachment=""
              data-bot-attachment-ref={attachment.ref}
              {...stylex.props(styles.item)}
            >
              {content}
            </span>
          );
        }
        return (
          <button
            key={attachment.ref}
            type="button"
            data-bot-attachment=""
            data-bot-attachment-ref={href ?? attachment.ref}
            title={attachment.label}
            onClick={() => {
              if (href) {
                if (onOpenLink?.(href, attachment.label)) return;
                void openExternalUrl(href);
                return;
              }
              onOpenAttachment?.(attachment);
            }}
            {...stylex.props(styles.item, styles.clickable)}
          >
            {content}
          </button>
        );
      })}
    </div>
  );
}
