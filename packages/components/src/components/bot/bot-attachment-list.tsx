import * as stylex from '@stylexjs/stylex';
import type { BotInboxAttachment, SessionId } from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Film, FileText, Image as ImageIcon, Link2 } from 'lucide-react';
import { useState } from 'react';
import { openExternalUrl } from '@/lib/native-browser';

const IMAGE_URL_EXT = /\.(png|jpe?g|webp|gif|avif)(?:$|[?#])/i;
const VIDEO_URL_EXT = /\.(mp4|webm|mov)(?:$|[?#])/i;

const styles = stylex.create({
  wrapper: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 0,
  },
  list: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
    alignItems: 'center',
    minWidth: 0,
  },
  previewGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))',
    gap: space[1.5],
    width: '100%',
    minWidth: 0,
  },
  previewCard: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    padding: 0,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    cursor: 'pointer',
    textAlign: 'start',
    fontFamily: 'inherit',
  },
  previewImage: {
    display: 'block',
    width: '100%',
    height: 84,
    objectFit: 'cover',
    backgroundColor: colors.wellBackground,
  },
  previewCaption: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 4,
    paddingInline: 6,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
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

const isPreviewableImageUrl = (attachment: BotInboxAttachment): boolean =>
  isSafeHttpUrl(attachment.ref) &&
  (attachment.kind === 'image' || IMAGE_URL_EXT.test(attachment.ref));

const isVideoUrl = (attachment: BotInboxAttachment): boolean =>
  isSafeHttpUrl(attachment.ref) && VIDEO_URL_EXT.test(attachment.ref);

function AttachmentIcon({ attachment }: { attachment: BotInboxAttachment }) {
  if (attachment.kind === 'image' || attachment.ref.startsWith('image:')) {
    return <ImageIcon size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
  }
  if (isVideoUrl(attachment)) {
    return <Film size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
  }
  if (isSafeHttpUrl(attachment.ref)) {
    return <Link2 size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
  }
  return <FileText size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
}

function ImagePreviewTile({
  attachment,
  onOpenLink,
  onError,
}: {
  attachment: BotInboxAttachment;
  onOpenLink?: (href: string, label?: string) => boolean;
  onError: () => void;
}) {
  return (
    <button
      type="button"
      data-bot-attachment=""
      data-bot-attachment-ref={attachment.ref}
      title={attachment.label}
      onClick={() => {
        if (onOpenLink?.(attachment.ref, attachment.label)) return;
        void openExternalUrl(attachment.ref);
      }}
      {...stylex.props(styles.previewCard)}
    >
      <img
        src={attachment.ref}
        alt={attachment.label}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={onError}
        {...stylex.props(styles.previewImage)}
      />
      <span {...stylex.props(styles.previewCaption)}>
        <ImageIcon size={11} aria-hidden="true" {...stylex.props(styles.icon)} />
        <span {...stylex.props(styles.label)}>{attachment.label}</span>
      </span>
    </button>
  );
}

/**
 * Shared compact renderer for Bot card/question/Inbox attachment references.
 * Safe http(s) links open via `onOpenLink` or native browser fallback.
 * When `showPreviews` is enabled, safe http(s) image URLs render inline
 * thumbnails (falling back to chips on load error). Session refs
 * (`image:`/`file:`) stay safe chips and never expose raw machine paths.
 */
export function BotAttachmentList({
  attachments,
  sessionId,
  onOpenLink,
  onOpenAttachment,
  resolvableRefs,
  showPreviews = false,
  xstyle,
}: {
  attachments: readonly BotInboxAttachment[];
  sessionId: SessionId;
  onOpenLink?: (href: string, label?: string) => boolean;
  onOpenAttachment?: (attachment: BotInboxAttachment) => boolean;
  resolvableRefs?: ReadonlySet<string>;
  showPreviews?: boolean;
  xstyle?: stylex.StyleXStyles;
}) {
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(() => new Set());
  if (attachments.length === 0) return null;

  const previewableImages = showPreviews
    ? attachments.filter((att) => isPreviewableImageUrl(att) && !failedImages.has(att.ref))
    : [];
  const previewRefs = new Set(previewableImages.map((att) => att.ref));
  const chips = attachments.filter((att) => !previewRefs.has(att.ref));

  return (
    <div
      data-bot-attachment-list=""
      data-bot-attachment-session={sessionId}
      {...stylex.props(styles.wrapper, xstyle)}
    >
      {previewableImages.length > 0 ? (
        <div {...stylex.props(styles.previewGrid)}>
          {previewableImages.map((attachment) => (
            <ImagePreviewTile
              key={attachment.ref}
              attachment={attachment}
              onOpenLink={onOpenLink}
              onError={() =>
                setFailedImages((prev) => {
                  const next = new Set(prev);
                  next.add(attachment.ref);
                  return next;
                })
              }
            />
          ))}
        </div>
      ) : null}
      {chips.length > 0 ? (
        <div {...stylex.props(styles.list)}>
          {chips.map((attachment) => {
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
      ) : null}
    </div>
  );
}
