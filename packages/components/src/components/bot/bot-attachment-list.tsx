import * as stylex from '@stylexjs/stylex';
import type { BotInboxAttachment, SessionId } from '@lody/shared';
import { Dialog } from '@lody/ui/dialog';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  ChevronDown,
  ExternalLink,
  Film,
  FileText,
  Image as ImageIcon,
  Link2,
  Paperclip,
  Play,
} from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { openExternalUrl } from '@/lib/native-browser';

const IMAGE_URL_EXT = /\.(png|jpe?g|webp|gif|avif)(?:$|[?#])/i;
const VIDEO_URL_EXT = /\.(mp4|webm|mov)(?:$|[?#])/i;

const styles = stylex.create({
  wrapper: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
  },
  trayToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: space[1.5],
    minHeight: 26,
    paddingBlock: 2,
    paddingInline: space[2],
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: {
      default: colors.secondaryBackground,
      ':hover': colors.hoverFill,
    },
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
    fontFamily: 'inherit',
  },
  trayChevron: {
    flexShrink: 0,
    transitionProperty: 'transform',
    transitionDuration: '140ms',
    transform: 'rotate(-90deg)',
  },
  trayChevronOpen: {
    transform: 'rotate(0deg)',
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
    gridTemplateColumns: 'repeat(auto-fill, minmax(136px, 1fr))',
    gap: space[2],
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
    borderColor: {
      default: colors.separator,
      ':hover': colors.tertiaryLabel,
    },
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    cursor: 'pointer',
    textAlign: 'start',
    fontFamily: 'inherit',
  },
  previewMediaBox: {
    position: 'relative',
    width: '100%',
    aspectRatio: '4 / 3',
    overflow: 'hidden',
    backgroundColor: colors.wellBackground,
  },
  previewMedia: {
    display: 'block',
    width: '100%',
    height: '100%',
    objectFit: 'cover',
  },
  playOverlay: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.24)',
    pointerEvents: 'none',
  },
  playBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 32,
    height: 32,
    borderRadius: '9999px',
    backgroundColor: 'rgba(0, 0, 0, 0.68)',
    color: '#ffffff',
  },
  previewCaption: {
    display: 'flex',
    alignItems: 'center',
    gap: 5,
    paddingBlock: 5,
    paddingInline: 7,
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
    minHeight: 28,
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
    fontFamily: 'inherit',
  },
  chipThumb: {
    width: 20,
    height: 20,
    borderRadius: 4,
    objectFit: 'cover',
    flexShrink: 0,
    backgroundColor: colors.wellBackground,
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
  lightboxHeaderRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
  },
  lightboxExternalBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 4,
    paddingInline: space[2],
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.small,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    cursor: 'pointer',
    fontFamily: 'inherit',
  },
  lightboxBody: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: space[4],
    backgroundColor: colors.wellBackground,
    overflow: 'auto',
    maxHeight: 'calc(86vh - 64px)',
  },
  lightboxImage: {
    display: 'block',
    maxWidth: '100%',
    maxHeight: '72vh',
    objectFit: 'contain',
    borderRadius: radius.medium,
  },
  lightboxVideo: {
    display: 'block',
    width: '100%',
    maxHeight: '72vh',
    borderRadius: radius.medium,
    backgroundColor: '#000000',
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

const isRecordingAttachment = (attachment: BotInboxAttachment): boolean =>
  attachment.kind === 'recording' || VIDEO_URL_EXT.test(attachment.ref);

const isImageAttachment = (attachment: BotInboxAttachment): boolean =>
  !isRecordingAttachment(attachment) &&
  (attachment.kind === 'image' ||
    attachment.ref.startsWith('image:') ||
    IMAGE_URL_EXT.test(attachment.ref));

const resolveMediaUrl = (
  attachment: BotInboxAttachment,
  resolvedMediaUrls?: ReadonlyMap<string, string>
): string | null => {
  if (isSafeHttpUrl(attachment.ref)) return attachment.ref;
  return resolvedMediaUrls?.get(attachment.ref) ?? null;
};

function AttachmentIcon({ attachment }: { attachment: BotInboxAttachment }) {
  if (isRecordingAttachment(attachment)) {
    return <Film size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
  }
  if (isImageAttachment(attachment)) {
    return <ImageIcon size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
  }
  if (isSafeHttpUrl(attachment.ref)) {
    return <Link2 size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
  }
  return <FileText size={13} aria-hidden="true" {...stylex.props(styles.icon)} />;
}

function MediaPreviewTile({
  attachment,
  mediaUrl,
  mediaKind,
  onOpen,
  onError,
}: {
  attachment: BotInboxAttachment;
  mediaUrl: string;
  mediaKind: 'image' | 'recording';
  onOpen: () => void;
  onError: () => void;
}) {
  return (
    <button
      type="button"
      data-bot-attachment=""
      data-bot-attachment-ref={attachment.ref}
      data-bot-attachment-media={mediaKind}
      title={attachment.label}
      onClick={onOpen}
      {...stylex.props(styles.previewCard)}
    >
      <div {...stylex.props(styles.previewMediaBox)}>
        {mediaKind === 'recording' ? (
          <>
            <video
              src={mediaUrl}
              muted
              preload="metadata"
              playsInline
              onError={onError}
              {...stylex.props(styles.previewMedia)}
            />
            <span {...stylex.props(styles.playOverlay)} aria-hidden="true">
              <span {...stylex.props(styles.playBadge)}>
                <Play size={14} fill="currentColor" />
              </span>
            </span>
          </>
        ) : (
          <img
            src={mediaUrl}
            alt={attachment.label}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={onError}
            {...stylex.props(styles.previewMedia)}
          />
        )}
      </div>
      <span {...stylex.props(styles.previewCaption)}>
        {mediaKind === 'recording' ? (
          <Film size={11} aria-hidden="true" {...stylex.props(styles.icon)} />
        ) : (
          <ImageIcon size={11} aria-hidden="true" {...stylex.props(styles.icon)} />
        )}
        <span {...stylex.props(styles.label)}>{attachment.label}</span>
      </span>
    </button>
  );
}

type LightboxState = {
  readonly attachment: BotInboxAttachment;
  readonly mediaUrl: string;
  readonly mediaKind: 'image' | 'recording';
};

/**
 * Shared renderer for Bot card, question, and Needs-you Inbox attachments.
 * - Resolves both safe http(s) URLs and session `image:`/`file:` refs (via `resolvedMediaUrls`).
 * - When `showPreviews` is enabled, renders visual images and 4:3 recording tiles with a
 *   built-in Lightbox / `<video>` modal, falling back cleanly to chips on load error.
 * - When `collapsible` is enabled (Needs-you Deck), wraps items in a compact `[📎 N]` tray.
 */
export function BotAttachmentList({
  attachments,
  sessionId,
  onOpenLink,
  onOpenAttachment,
  resolvableRefs,
  resolvedMediaUrls,
  showPreviews = false,
  collapsible = false,
  defaultOpen,
  xstyle,
}: {
  attachments: readonly BotInboxAttachment[];
  sessionId: SessionId;
  onOpenLink?: (href: string, label?: string) => boolean;
  onOpenAttachment?: (attachment: BotInboxAttachment) => boolean;
  resolvableRefs?: ReadonlySet<string>;
  resolvedMediaUrls?: ReadonlyMap<string, string>;
  showPreviews?: boolean;
  collapsible?: boolean;
  defaultOpen?: boolean;
  xstyle?: stylex.StyleXStyles;
}) {
  const { t } = useTranslation();
  const [failedRefs, setFailedRefs] = useState<ReadonlySet<string>>(() => new Set());
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);

  const previewTiles: LightboxState[] = showPreviews
    ? attachments.flatMap<LightboxState>((attachment) => {
        if (failedRefs.has(attachment.ref)) return [];
        const mediaUrl = resolveMediaUrl(attachment, resolvedMediaUrls);
        if (!mediaUrl) return [];
        if (isRecordingAttachment(attachment)) {
          return [{ attachment, mediaUrl, mediaKind: 'recording' }];
        }
        if (isImageAttachment(attachment)) {
          return [{ attachment, mediaUrl, mediaKind: 'image' }];
        }
        return [];
      })
    : [];

  const [trayOpen, setTrayOpen] = useState<boolean>(
    () => defaultOpen ?? (!collapsible || previewTiles.length > 0)
  );

  if (attachments.length === 0) return null;

  const previewRefs = new Set(previewTiles.map((entry) => entry.attachment.ref));
  const chips = attachments.filter((att) => !previewRefs.has(att.ref));
  const contentVisible = !collapsible || trayOpen;

  const markFailed = (ref: string) =>
    setFailedRefs((prev) => {
      const next = new Set(prev);
      next.add(ref);
      return next;
    });

  return (
    <div
      data-bot-attachment-list=""
      data-bot-attachment-session={sessionId}
      {...stylex.props(styles.wrapper, xstyle)}
    >
      {collapsible ? (
        <button
          type="button"
          data-bot-attachment-tray-toggle=""
          aria-expanded={trayOpen}
          onClick={() => setTrayOpen((open) => !open)}
          {...stylex.props(styles.trayToggle)}
        >
          <Paperclip size={12} aria-hidden="true" {...stylex.props(styles.icon)} />
          <span>
            {t('inbox.bot.attachmentsCount', 'Attachments ({{count}})', {
              count: attachments.length,
            })}
          </span>
          <ChevronDown
            size={12}
            aria-hidden="true"
            {...stylex.props(styles.trayChevron, trayOpen && styles.trayChevronOpen)}
          />
        </button>
      ) : null}

      {contentVisible ? (
        <>
          {previewTiles.length > 0 ? (
            <div data-bot-attachment-media-grid="" {...stylex.props(styles.previewGrid)}>
              {previewTiles.map(({ attachment, mediaUrl, mediaKind }) => (
                <MediaPreviewTile
                  key={attachment.ref}
                  attachment={attachment}
                  mediaUrl={mediaUrl}
                  mediaKind={mediaKind}
                  onOpen={() => setLightbox({ attachment, mediaUrl, mediaKind })}
                  onError={() => markFailed(attachment.ref)}
                />
              ))}
            </div>
          ) : null}

          {chips.length > 0 ? (
            <div {...stylex.props(styles.list)}>
              {chips.map((attachment) => {
                const href = isSafeHttpUrl(attachment.ref) ? attachment.ref : null;
                const mediaUrl = resolveMediaUrl(attachment, resolvedMediaUrls);
                const canOpenLightbox =
                  !href &&
                  Boolean(mediaUrl) &&
                  (isImageAttachment(attachment) || isRecordingAttachment(attachment)) &&
                  !failedRefs.has(attachment.ref);
                const canOpenRef =
                  !href &&
                  Boolean(onOpenAttachment) &&
                  (!resolvableRefs || resolvableRefs.has(attachment.ref));
                const showThumb =
                  Boolean(mediaUrl) &&
                  isImageAttachment(attachment) &&
                  !failedRefs.has(attachment.ref);
                const content = (
                  <>
                    {showThumb ? (
                      <img
                        src={mediaUrl!}
                        alt=""
                        aria-hidden="true"
                        onError={() => markFailed(attachment.ref)}
                        {...stylex.props(styles.chipThumb)}
                      />
                    ) : (
                      <AttachmentIcon attachment={attachment} />
                    )}
                    <span {...stylex.props(styles.label)}>{attachment.label}</span>
                  </>
                );
                if (!href && !canOpenRef && !canOpenLightbox) {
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
                      if (canOpenLightbox && mediaUrl) {
                        setLightbox({
                          attachment,
                          mediaUrl,
                          mediaKind: isRecordingAttachment(attachment) ? 'recording' : 'image',
                        });
                        return;
                      }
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
        </>
      ) : null}

      {lightbox ? (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open) setLightbox(null);
          }}
        >
          <Dialog.Content
            padding="none"
            gap="none"
            data-bot-attachment-lightbox={lightbox.mediaKind}
            style={{ width: 'min(88vw, 960px)', maxHeight: '86vh' }}
          >
            <Dialog.Header>
              <div {...stylex.props(styles.lightboxHeaderRow)}>
                <Dialog.Title>{lightbox.attachment.label}</Dialog.Title>
                {isSafeHttpUrl(lightbox.attachment.ref) ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (onOpenLink?.(lightbox.attachment.ref, lightbox.attachment.label)) {
                        setLightbox(null);
                        return;
                      }
                      void openExternalUrl(lightbox.attachment.ref);
                    }}
                    {...stylex.props(styles.lightboxExternalBtn)}
                  >
                    <ExternalLink size={12} aria-hidden="true" />
                    <span>{t('inbox.bot.openExternal', 'Open link')}</span>
                  </button>
                ) : null}
              </div>
            </Dialog.Header>
            <div {...stylex.props(styles.lightboxBody)}>
              {lightbox.mediaKind === 'recording' ? (
                <video
                  src={lightbox.mediaUrl}
                  controls
                  autoPlay
                  playsInline
                  {...stylex.props(styles.lightboxVideo)}
                />
              ) : (
                <img
                  src={lightbox.mediaUrl}
                  alt={lightbox.attachment.label}
                  referrerPolicy="no-referrer"
                  {...stylex.props(styles.lightboxImage)}
                />
              )}
            </div>
          </Dialog.Content>
        </Dialog.Root>
      ) : null}
    </div>
  );
}
