import { BOT_AVATAR_URL_MAX_CHARS } from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Spinner } from '@lody/ui/spinner';
import { Laptop, SquarePen } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { WINDOW_DRAG_EXEMPT_CLASS, useWindowDragRegionStyle } from '@/ui/window-drag-region';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { useOneShotBotLottie } from './bot-bubble-avatar';
import { LodyBotIcon } from './bot-icon-svg';

const AVATAR_EXPORT_SIZE_PX = 96;
const AVATAR_EXPORT_JPEG_QUALITY = 0.78;

const assertBoundedAvatarDataUrl = (url: string): string => {
  if (!url.startsWith('data:image/') || url.length > BOT_AVATAR_URL_MAX_CHARS) {
    throw new Error('Avatar image is too large. Please choose a smaller image.');
  }
  return url;
};

/**
 * Reads a user-selected local image file into a compact 96×96 square data URL
 * strictly bounded to `BOT_AVATAR_URL_MAX_CHARS` so Workspace Meta stays lightweight.
 */
export async function readLocalBotAvatarDataUrl(file: File): Promise<string> {
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Could not read image file'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read image file'));
    reader.readAsDataURL(file);
  });

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return assertBoundedAvatarDataUrl(rawDataUrl);
  }

  try {
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_EXPORT_SIZE_PX;
    canvas.height = AVATAR_EXPORT_SIZE_PX;
    const ctx = canvas.getContext('2d');
    if (!ctx) return assertBoundedAvatarDataUrl(rawDataUrl);

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('Image decode failed'));
      element.src = rawDataUrl;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) return assertBoundedAvatarDataUrl(rawDataUrl);

    const cropSize = Math.min(width, height);
    const sx = (width - cropSize) / 2;
    const sy = (height - cropSize) / 2;
    ctx.drawImage(
      img,
      sx,
      sy,
      cropSize,
      cropSize,
      0,
      0,
      AVATAR_EXPORT_SIZE_PX,
      AVATAR_EXPORT_SIZE_PX
    );
    const encoded = canvas.toDataURL('image/jpeg', AVATAR_EXPORT_JPEG_QUALITY);
    return assertBoundedAvatarDataUrl(encoded);
  } catch (error) {
    if (rawDataUrl.length <= BOT_AVATAR_URL_MAX_CHARS && rawDataUrl.startsWith('data:image/')) {
      return rawDataUrl;
    }
    throw error instanceof Error
      ? error
      : new Error('Avatar image is too large. Please choose a smaller image.');
  }
}

const HALO_BG = `radial-gradient(circle at 50% 42%, color-mix(in oklab, transparent, ${colors.accent} 18%) 0%, color-mix(in oklab, transparent, ${colors.accent} 4%) 58%, transparent 100%)`;

const mascotStyles = stylex.create({
  shell: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.full,
    backgroundImage: HALO_BG,
    flexShrink: 0,
    userSelect: 'none',
  },
  idleImage: {
    display: 'block',
    objectFit: 'contain',
    userSelect: 'none',
  },
  hidden: {
    opacity: 0,
  },
  lottieOverlay: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    pointerEvents: 'none',
  },
});

/**
 * Cute full-color animated jellyfish mascot used on the Bot onboarding screen.
 * Plays the happy Lottie greet once on mount (unless reduced motion is set) and
 * settles cleanly onto the crisp `idle.png` frame.
 */
export function LodyBotMascot({ size = 84 }: { size?: number }) {
  const { hostRef, svgVisible } = useOneShotBotLottie({
    mood: 'happy',
    size,
    playbackKey: 'mascot',
  });

  return (
    <div
      {...stylex.props(mascotStyles.shell)}
      style={{ width: size + 20, height: size + 20 }}
      data-lody-bot-mascot=""
    >
      <img
        src={coordinatorIdleAvatarUrl}
        alt=""
        width={size}
        height={size}
        draggable={false}
        {...stylex.props(mascotStyles.idleImage, svgVisible && mascotStyles.hidden)}
      />
      <div
        ref={hostRef}
        {...stylex.props(mascotStyles.lottieOverlay)}
        style={{ width: size + 20, height: size + 20 }}
      />
    </div>
  );
}

const topBarStyles = stylex.create({
  bar: {
    containerName: 'bot-header',
    containerType: 'inline-size',
    position: 'relative',
    zIndex: 20,
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    width: '100%',
    minWidth: 0,
    paddingInline: space[4],
    backgroundColor: colors.background,
    flexShrink: 0,
  },
  left: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flex: 1,
  },
  leadingSlot: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
  },
  identity: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 7,
    minWidth: 0,
  },
  identityButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 7,
    height: 28,
    minWidth: 0,
    paddingBlock: 0,
    paddingInline: 6,
    marginInlineStart: -6,
    borderWidth: 0,
    borderRadius: radius.medium,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    fontFamily: 'inherit',
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: '150ms',
  },
  icon: {
    color: colors.secondaryLabel,
    flexShrink: 0,
  },
  topBarAvatar: {
    display: 'block',
    width: 20,
    height: 20,
    borderRadius: radius.full,
    objectFit: 'cover',
    flexShrink: 0,
    userSelect: 'none',
  },
  sidebarAvatar: {
    display: 'block',
    width: 16,
    height: 16,
    borderRadius: radius.full,
    objectFit: 'cover',
    flexShrink: 0,
    userSelect: 'none',
    transitionProperty: 'filter, opacity',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  sidebarAvatarRail: { width: 18, height: 18 },
  sidebarAvatarLarge: { width: 28, height: 28 },
  sidebarAvatarIdle: {
    filter: {
      default: 'grayscale(0.6) saturate(0.75)',
      '@media (hover: hover)': { [stylex.when.ancestor(':hover')]: 'grayscale(0.15)' },
    },
    opacity: {
      default: 0.85,
      '@media (hover: hover)': { [stylex.when.ancestor(':hover')]: 1 },
    },
  },
  sidebarAvatarActive: {
    filter: 'none',
    opacity: 1,
  },
  name: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  metadata: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 24,
    maxWidth: 180,

    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    minWidth: 0,
    flexShrink: 1,
  },
  machine: { display: { default: 'inline-flex', '@container bot-header (width < 380px)': 'none' } },
  newChatLabel: { display: { default: 'inline', '@container bot-header (width < 420px)': 'none' } },
  machineLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  right: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
  },
  newChatButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 28,
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.medium,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
    },
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    whiteSpace: 'nowrap',
    cursor: { default: 'pointer', ':disabled': 'default' },
    opacity: { default: 1, ':disabled': 0.6 },
    transitionProperty: 'background-color, color, border-color',
    transitionDuration: '150ms',
  },
});

/**
 * Circular sidebar avatar for a named Bot. Rests subtly desaturated so it blends
 * with the sidebar's quiet project iconography, and warms into full color on
 * hover or when active.
 */
export function BotSidebarAvatar({
  avatarUrl,
  active,
  size = 16,
}: {
  avatarUrl?: string | null;
  active: boolean;
  size?: 16 | 18 | 28;
}) {
  const src = avatarUrl?.trim() || coordinatorIdleAvatarUrl;
  return (
    <img
      src={src}
      alt=""
      width={size}
      height={size}
      draggable={false}
      data-bot-sidebar-avatar=""
      {...stylex.props(
        topBarStyles.sidebarAvatar,
        size === 18 && topBarStyles.sidebarAvatarRail,
        size === 28 && topBarStyles.sidebarAvatarLarge,
        active ? topBarStyles.sidebarAvatarActive : topBarStyles.sidebarAvatarIdle
      )}
    />
  );
}

/**
 * Minimalist desktop top bar for the standalone Bot interface: displays only
 * the Bot's circular avatar (or line-art Lody Bot logo), Bot name, host machine
 * pill, and Bot-native controls (no tabs, no IDE launcher, no team sharing, no
 * normal overflow menu).
 */
export function BotSessionTopBar({
  botName,
  avatarUrl,
  ownerLabel,
  machineName,
  onIdentityClick,
  identityTitle,
  onNewConversation,
  newConversationLabel,
  newConversationTitle,
  creatingNewConversation = false,
  leftSlot,
  rightSlot,
  xstyle,
}: {
  botName: string;
  avatarUrl?: string | null;
  ownerLabel?: string | null;
  machineName?: string | null;
  onIdentityClick?: () => void;
  identityTitle?: string;
  onNewConversation?: () => void;
  newConversationLabel?: string;
  newConversationTitle?: string;
  creatingNewConversation?: boolean;
  leftSlot?: ReactNode;
  rightSlot?: ReactNode;
  xstyle?: stylex.StyleXStyles;
}) {
  const windowDragStyle = useWindowDragRegionStyle();
  const barProps = stylex.props(topBarStyles.bar, windowDragStyle, xstyle);
  const customAvatarUrl = avatarUrl?.trim() || null;
  const identityContent = (
    <>
      {customAvatarUrl ? (
        <img
          src={customAvatarUrl}
          alt=""
          width={20}
          height={20}
          draggable={false}
          data-bot-topbar-avatar=""
          {...stylex.props(topBarStyles.topBarAvatar)}
        />
      ) : (
        <LodyBotIcon size={16} strokeWidth={1.5} {...stylex.props(topBarStyles.icon)} />
      )}
      <span {...stylex.props(topBarStyles.name)}>{botName}</span>
    </>
  );

  return (
    <div {...barProps} data-testid="bot-session-top-bar">
      <div {...stylex.props(topBarStyles.left)}>
        {leftSlot ? (
          <div
            className={cn(
              stylex.props(topBarStyles.leadingSlot).className,
              WINDOW_DRAG_EXEMPT_CLASS
            )}
          >
            {leftSlot}
          </div>
        ) : null}
        {onIdentityClick ? (
          <button
            type="button"
            onClick={onIdentityClick}
            title={identityTitle}
            aria-label={identityTitle ?? botName}
            data-bot-topbar-settings=""
            className={cn(
              stylex.props(topBarStyles.identityButton).className,
              WINDOW_DRAG_EXEMPT_CLASS
            )}
          >
            {identityContent}
          </button>
        ) : (
          <div {...stylex.props(topBarStyles.identity)}>{identityContent}</div>
        )}
        {ownerLabel ? (
          <span
            {...stylex.props(topBarStyles.metadata)}
            title={ownerLabel}
            data-bot-topbar-owner=""
          >
            <span {...stylex.props(topBarStyles.machineLabel)}>{ownerLabel}</span>
          </span>
        ) : null}
        {machineName ? (
          <span {...stylex.props(topBarStyles.metadata, topBarStyles.machine)} title={machineName}>
            <Laptop size={11} aria-hidden="true" />
            <span {...stylex.props(topBarStyles.machineLabel)}>{machineName}</span>
          </span>
        ) : null}
      </div>
      {onNewConversation || rightSlot ? (
        <div className={cn(stylex.props(topBarStyles.right).className, WINDOW_DRAG_EXEMPT_CLASS)}>
          {onNewConversation ? (
            <button
              type="button"
              disabled={creatingNewConversation}
              onClick={onNewConversation}
              title={newConversationTitle ?? newConversationLabel}
              aria-label={newConversationTitle ?? newConversationLabel ?? 'New conversation'}
              data-bot-topbar-new-chat=""
              {...stylex.props(topBarStyles.newChatButton)}
            >
              {creatingNewConversation ? (
                <Spinner size="small" />
              ) : (
                <SquarePen size={14} aria-hidden="true" />
              )}
              {newConversationLabel ? (
                <span {...stylex.props(topBarStyles.newChatLabel)}>{newConversationLabel}</span>
              ) : null}
            </button>
          ) : null}
          {rightSlot}
        </div>
      ) : null}
    </div>
  );
}
