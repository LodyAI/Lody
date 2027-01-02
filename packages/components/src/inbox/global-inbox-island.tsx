import * as stylex from '@stylexjs/stylex';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Kbd } from '@lody/ui/kbd';
import { Spinner } from '@lody/ui/spinner';
import { forcedThemeClassNames } from '@lody/ui/theme';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  AlertCircle,
  ArrowLeft,
  Bell,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CornerDownRight,
  Hand,
  Inbox,
  MessageSquare,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { commands, formatKeyBinding, type ShortcutCommandId } from '@/lib/commands';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { WINDOW_DRAG_EXEMPT_CLASS, WindowDragStrip } from '@/ui/window-drag-region';
import { useOptionalInbox } from './inbox-context';
import { filterInboxItems } from './model';
import type {
  InboxAction,
  InboxController,
  InboxFilter,
  InboxIconKind,
  InboxItem,
  InboxTone,
  InboxVisual,
} from './types';

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';
const NARROW = '@media (max-width: 599px), (max-height: 479px)';
const SPRING = 'cubic-bezier(0.34, 1.56, 0.64, 1)';
const ISLAND_SURFACE = colors.raisedBackground;
const ISLAND_HOVER = `color-mix(in oklab, ${colors.raisedBackground}, ${colors.label} 7%)`;
const ISLAND_MUTED = `color-mix(in oklab, ${colors.label} 68%, transparent)`;
const ISLAND_CHIP = `color-mix(in oklab, ${colors.label} 15%, transparent)`;
const ISLAND_DISMISS_HOVER = `color-mix(in oklab, ${colors.label} 14%, transparent)`;
const ISLAND_RIM = `color-mix(in oklab, ${colors.label} 14%, transparent)`;
const ISLAND_TOP_HIGHLIGHT = `color-mix(in oklab, ${colors.label} 10%, transparent)`;
const ISLAND_CAPSULE_SHADOW = `inset 0 1px 0 ${ISLAND_TOP_HIGHLIGHT}, 0 0 0 1px ${ISLAND_RIM}, 0 8px 20px -4px hsl(0 0% 0% / 0.5)`;
const ISLAND_PEEK_SHADOW = `inset 0 1px 0 ${ISLAND_TOP_HIGHLIGHT}, 0 0 0 1px ${ISLAND_RIM}, 0 18px 42px -8px hsl(0 0% 0% / 0.62)`;
const INSET_FOCUS_RING = `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`;
const WARNING_FILM = `color-mix(in oklab, transparent, ${colors.warning} 14%)`;
const ACCENT_FILM = `color-mix(in oklab, transparent, ${colors.accent} 13%)`;
const DANGER_FILM = `color-mix(in oklab, transparent, ${colors.destructive} 14%)`;
const SUCCESS_FILM = `color-mix(in oklab, transparent, ${colors.success} 14%)`;
const DETAIL_BACKDROP = `color-mix(in oklab, ${colors.overlay} 36%, transparent)`;

const backdropFade = stylex.keyframes({
  '0%': { opacity: 0 },
  '100%': { opacity: 1 },
});

const islandPop = stylex.keyframes({
  '0%': { opacity: 0, transform: 'translateY(-8px) scale(0.92)' },
  '65%': { opacity: 1, transform: 'translateY(0) scale(1.015)' },
  '100%': { opacity: 1, transform: 'translateY(0) scale(1)' },
});

const islandRise = stylex.keyframes({
  '0%': { opacity: 0, transform: 'translateY(-6px) scale(0.96)' },
  '100%': { opacity: 1, transform: 'translateY(0) scale(1)' },
});

const dotPulse = stylex.keyframes({
  '0%': { boxShadow: `0 0 0 0 color-mix(in oklab, transparent, ${colors.warning} 70%)` },
  '70%': { boxShadow: `0 0 0 6px color-mix(in oklab, transparent, ${colors.warning} 0%)` },
  '100%': { boxShadow: `0 0 0 0 color-mix(in oklab, transparent, ${colors.warning} 0%)` },
});

const styles = stylex.create({
  anchorOverlay: {
    position: 'absolute',
    top: {
      default: 52,
      [NARROW]: 'calc(52px + env(safe-area-inset-top, 0px))',
    },
    bottom: {
      default: null,
      [NARROW]: 0,
    },
    left: 0,
    right: 0,
    zIndex: 45,
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'center',
    paddingLeft: {
      default: space[3],
      [NARROW]: 'max(8px, env(safe-area-inset-left, 0px))',
    },
    paddingRight: {
      default: space[3],
      [NARROW]: 'max(8px, env(safe-area-inset-right, 0px))',
    },
    paddingBottom: {
      default: 0,
      [NARROW]: 'max(8px, env(safe-area-inset-bottom, 0px))',
    },
    pointerEvents: 'none',
  },
  anchorOverlayExpanded: {
    top: 0,
    bottom: 0,
    paddingTop: {
      default: 52,
      [NARROW]: 'calc(52px + env(safe-area-inset-top, 0px))',
    },
    paddingLeft: {
      default: space[6],
      [NARROW]: 'max(8px, env(safe-area-inset-left, 0px))',
    },
    paddingRight: {
      default: space[6],
      [NARROW]: 'max(8px, env(safe-area-inset-right, 0px))',
    },
    paddingBottom: {
      default: space[6],
      [NARROW]: 'max(12px, env(safe-area-inset-bottom, 0px))',
    },
  },
  detailBackdrop: {
    position: 'fixed',
    inset: 0,
    minHeight: '100dvh',
    zIndex: 44,
    backgroundColor: DETAIL_BACKDROP,
    pointerEvents: 'auto',
    animationName: { default: backdropFade, [REDUCED_MOTION]: 'none' },
    animationDuration: duration.fast,
    animationTimingFunction: ease.standard,
  },

  capsule: {
    pointerEvents: 'auto',
    boxSizing: 'border-box',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    maxWidth: '100%',
    minWidth: 0,
    height: 32,
    paddingInlineStart: 11,
    paddingInlineEnd: 12,
    borderWidth: 0,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: { default: ISLAND_SURFACE, ':hover': ISLAND_HOVER },
    boxShadow: ISLAND_CAPSULE_SHADOW,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
    transformOrigin: 'top center',
    animationName: { default: islandRise, [REDUCED_MOTION]: 'none' },
    animationDuration: duration.regular,
    animationTimingFunction: ease.standard,
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
  },
  capsuleDot: {
    width: 8,
    height: 8,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.warning,
    animationName: { default: dotPulse, [REDUCED_MOTION]: 'none' },
    animationDuration: '2s',
    animationIterationCount: 'infinite',
  },
  capsuleCount: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  capsuleNoticeTag: {
    flexShrink: 0,
    paddingInline: 6,
    paddingBlock: 1,
    borderRadius: radius.full,
    backgroundColor: ISLAND_CHIP,
    color: ISLAND_MUTED,
    fontSize: text.captionSize,
    lineHeight: '14px',
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
  },
  capsuleChevron: {
    flexShrink: 0,
    color: ISLAND_MUTED,
  },

  peekShell: {
    pointerEvents: 'auto',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    width: 'min(520px, 100%)',
    minWidth: 0,
    paddingBlock: 6,
    paddingInline: 8,
    borderRadius: 24,
    cornerShape: corner.round,
    backgroundColor: ISLAND_SURFACE,
    boxShadow: ISLAND_PEEK_SHADOW,
    color: colors.label,
    transformOrigin: 'top center',
    animationName: { default: islandPop, [REDUCED_MOTION]: 'none' },
    animationDuration: '400ms',
    animationTimingFunction: SPRING,
  },
  peekMainBtnInner: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
    paddingBlock: 2,
    paddingInlineStart: 0,
    paddingInlineEnd: 4,
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: { default: 'transparent', ':hover': ISLAND_HOVER },
    color: 'inherit',
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
  },
  peekAvatar: {
    width: 32,
    height: 32,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.elevatedBackground,
    objectFit: 'contain',
  },
  avatarCover: {
    objectFit: 'cover',
  },
  peekIconCircle: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 32,
    height: 32,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: `color-mix(in oklab, ${colors.warning} 20%, transparent)`,
    color: colors.warning,
  },
  peekIconAccent: {
    backgroundColor: `color-mix(in oklab, ${colors.accent} 20%, transparent)`,
    color: colors.accent,
  },
  peekIconDanger: {
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 20%, transparent)`,
    color: colors.destructive,
  },
  peekIconSuccess: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 20%, transparent)`,
    color: colors.success,
  },
  peekBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    flex: 1,
    minWidth: 0,
  },
  peekEyebrow: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.warning,
  },
  peekEyebrowAccent: { color: colors.accent },
  peekEyebrowDanger: { color: colors.destructive },
  peekEyebrowSuccess: { color: colors.success },
  peekEyebrowText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  peekDot: {
    width: 6,
    height: 6,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.warning,
  },
  peekDotAccent: { backgroundColor: colors.accent },
  peekDotDanger: { backgroundColor: colors.destructive },
  peekDotSuccess: { backgroundColor: colors.success },
  peekExtraBadge: {
    flexShrink: 0,
    paddingInline: 5,
    paddingBlock: 1,
    borderRadius: radius.full,
    backgroundColor: ISLAND_CHIP,
    color: colors.label,
    fontSize: text.captionSize,
    lineHeight: '14px',
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
  },
  peekTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
  },
  peekActionChip: {
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    height: 26,
    paddingInline: 11,
    borderRadius: radius.full,
    backgroundColor: ISLAND_CHIP,
    color: colors.label,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
  },
  peekDismissBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    flexShrink: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: { default: 'transparent', ':hover': ISLAND_DISMISS_HOVER },
    color: { default: ISLAND_MUTED, ':hover': colors.label },
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
  },

  panel: {
    pointerEvents: 'auto',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    width: 'min(700px, 100%)',
    maxHeight: 'min(100%, 900px)',
    overflow: 'hidden',
    minWidth: 0,
    borderRadius: 18,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.large,
    color: colors.label,
    transformOrigin: 'top center',
    animationName: { default: islandPop, [REDUCED_MOTION]: 'none' },
    animationDuration: '300ms',
    animationTimingFunction: SPRING,
  },
  panelDetail: {
    width: 'min(780px, 100%)',
  },
  header: {
    flexShrink: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
    paddingBlock: space[3],
    paddingInline: { default: space[6], [NARROW]: space[3] },
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  headerLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  headerTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    whiteSpace: 'nowrap',
  },
  headerRight: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  headerDetailMeta: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    gap: 1,
  },
  headerDetailEyebrow: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  headerDetailTitle: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },

  filterBar: {
    flexShrink: 0,
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 8,
    paddingInline: { default: space[6], [NARROW]: space[3] },
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    overflowX: 'auto',
  },
  filterPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 26,
    paddingInline: 10,
    borderWidth: 0,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    whiteSpace: 'nowrap',
    flexShrink: 0,
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
  },
  filterPillActive: {
    backgroundColor: colors.secondaryBackground,
    color: colors.label,
    fontWeight: 600,
  },
  filterDotWarning: {
    width: 6,
    height: 6,
    borderRadius: radius.full,
    backgroundColor: colors.warning,
    flexShrink: 0,
  },
  filterCount: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },

  listBody: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingBlock: space[4],
    paddingInline: { default: space[6], [NARROW]: space[3] },
  },
  detailBody: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
  },
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 0,
  },
  sectionHeading: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingInline: 2,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
  },
  groupCard: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    overflow: 'hidden',
  },

  row: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'flex-start',
    gap: 10,
    width: '100%',
    minWidth: 0,
    paddingBlock: 10,
    paddingInline: space[3],
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
  },
  rowInteractive: {
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
  },
  rowSeparated: {
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  rowMainBtn: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 10,
    flex: 1,
    minWidth: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    boxShadow: { default: 'none', ':focus-visible': INSET_FOCUS_RING },
    outlineStyle: 'none',
    borderRadius: radius.small,
    color: 'inherit',
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
  },
  rowVisualAvatar: {
    width: 28,
    height: 28,
    flexShrink: 0,
    marginTop: 1,
    borderRadius: radius.full,
    backgroundColor: colors.elevatedBackground,
    objectFit: 'contain',
  },
  rowVisualTile: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 28,
    height: 28,
    flexShrink: 0,
    marginTop: 1,
    borderRadius: radius.small,
    cornerShape: corner.round,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.secondaryLabel,
  },
  tileWarning: {
    backgroundColor: WARNING_FILM,
    boxShadow: 'none',
    color: colors.warning,
  },
  tileAccent: {
    backgroundColor: ACCENT_FILM,
    boxShadow: 'none',
    color: colors.accent,
  },
  tileDanger: {
    backgroundColor: DANGER_FILM,
    boxShadow: 'none',
    color: colors.destructive,
  },
  tileSuccess: {
    backgroundColor: SUCCESS_FILM,
    boxShadow: 'none',
    color: colors.success,
  },
  rowContent: {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    flex: 1,
    minWidth: 0,
  },
  rowMeta: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  rowUrgencyDot: {
    width: 6,
    height: 6,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.warning,
  },
  rowEyebrow: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
  },
  rowTime: {
    flexShrink: 0,
    marginInlineStart: 'auto',
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  rowTitle: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflowWrap: 'anywhere',
  },
  rowSubtitle: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  rowActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    marginTop: 6,
  },
  rowSide: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
    marginTop: 3,
    color: colors.tertiaryLabel,
  },

  emptyState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    paddingBlock: space[6],
    paddingInline: space[4],
    textAlign: 'center',
  },
  emptyIcon: {
    color: colors.tertiaryLabel,
  },
  emptyTitle: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
  },
  emptySubtitle: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    maxWidth: 320,
  },
  spinner: {
    width: 12,
    height: 12,
  },
});

function renderIconGlyph(icon: InboxIconKind, size: number) {
  switch (icon) {
    case 'sparkles':
      return <Sparkles size={size} aria-hidden="true" />;
    case 'shield':
      return <ShieldAlert size={size} aria-hidden="true" />;
    case 'hand':
      return <Hand size={size} aria-hidden="true" />;
    case 'alert':
      return <AlertCircle size={size} aria-hidden="true" />;
    case 'message':
      return <MessageSquare size={size} aria-hidden="true" />;
    case 'check_square':
      return <CheckSquare size={size} aria-hidden="true" />;
    case 'bell':
      return <Bell size={size} aria-hidden="true" />;
    default:
      return <Inbox size={size} aria-hidden="true" />;
  }
}

function toneStyle(tone?: InboxTone) {
  switch (tone) {
    case 'warning':
      return styles.tileWarning;
    case 'accent':
      return styles.tileAccent;
    case 'danger':
      return styles.tileDanger;
    case 'success':
      return styles.tileSuccess;
    default:
      return undefined;
  }
}

function RowVisual({ visual }: { visual: InboxVisual }) {
  if (visual.kind === 'avatar') {
    return (
      <img
        src={visual.src}
        alt=""
        width={28}
        height={28}
        draggable={false}
        {...stylex.props(styles.rowVisualAvatar, visual.cover && styles.avatarCover)}
      />
    );
  }
  return (
    <span {...stylex.props(styles.rowVisualTile, toneStyle(visual.tone))} aria-hidden="true">
      {renderIconGlyph(visual.icon, 14)}
    </span>
  );
}

function InboxRowView({
  item,
  separated,
  onActivate,
  onRunAction,
  busyActionKey,
  onDismiss,
}: {
  item: InboxItem;
  separated: boolean;
  onActivate: (item: InboxItem) => void;
  onRunAction: (itemId: string, action: InboxAction) => void;
  busyActionKey: string | null;
  onDismiss?: (item: InboxItem) => void;
}) {
  const { t } = useTranslation();
  const timeLabel =
    Number.isFinite(item.timestamp) && item.timestamp > 0
      ? formatCompactRelativeTime(item.timestamp)
      : null;
  const clickable = Boolean(item.renderDetail || item.onOpen);

  return (
    <div
      data-inbox-item={item.id}
      data-inbox-category={item.category}
      data-inbox-urgency={item.urgency}
      {...stylex.props(
        styles.row,
        clickable && styles.rowInteractive,
        separated && styles.rowSeparated
      )}
    >
      <div {...stylex.props(styles.rowContent)}>
        <button
          type="button"
          disabled={!clickable}
          onClick={() => onActivate(item)}
          data-inbox-item-open=""
          {...stylex.props(styles.rowMainBtn)}
        >
          <RowVisual visual={item.visual} />
          <span {...stylex.props(styles.rowContent)}>
            <span {...stylex.props(styles.rowMeta)}>
              {item.urgency === 'action' ? (
                <span {...stylex.props(styles.rowUrgencyDot)} aria-hidden="true" />
              ) : null}
              <span {...stylex.props(styles.rowEyebrow)}>{item.eyebrow}</span>
              {item.badge ? <Badge tone="neutral">{item.badge}</Badge> : null}
              {timeLabel ? <span {...stylex.props(styles.rowTime)}>{timeLabel}</span> : null}
            </span>
            <span {...stylex.props(styles.rowTitle)}>{item.title}</span>
            {item.subtitle ? (
              <span {...stylex.props(styles.rowSubtitle)}>{item.subtitle}</span>
            ) : null}
          </span>
        </button>

        {item.actions && item.actions.length > 0 ? (
          <div {...stylex.props(styles.rowActions)}>
            {item.actions.map((action) => {
              const actionKey = `${item.id}:${action.id}`;
              const isBusy = Boolean(action.busy || busyActionKey === actionKey);
              const variant =
                action.tone === 'primary'
                  ? 'primary'
                  : action.tone === 'destructive'
                    ? 'destructive'
                    : action.tone === 'ghost'
                      ? 'ghost'
                      : 'secondary';
              return (
                <Button
                  key={action.id}
                  size="mini"
                  variant={variant}
                  disabled={Boolean(action.disabled || isBusy || busyActionKey !== null)}
                  data-inbox-item-action={action.id}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRunAction(item.id, action);
                  }}
                >
                  {isBusy ? <Spinner label={null} {...stylex.props(styles.spinner)} /> : null}
                  {action.label}
                </Button>
              );
            })}
          </div>
        ) : null}
      </div>

      <div {...stylex.props(styles.rowSide)}>
        {onDismiss && item.onDismiss ? (
          <Button
            icon
            size="mini"
            variant="ghost"
            disabled={busyActionKey !== null}
            title={t('common.dismiss', 'Dismiss')}
            aria-label={t('common.dismiss', 'Dismiss')}
            data-inbox-item-dismiss=""
            onClick={(event) => {
              event.stopPropagation();
              onDismiss(item);
            }}
          >
            <X size={13} aria-hidden="true" />
          </Button>
        ) : null}
        {clickable ? <ChevronRight size={14} aria-hidden="true" /> : null}
      </div>
    </div>
  );
}

export interface GlobalInboxIslandViewProps {
  readonly controller: InboxController;
  readonly shortcutHint?: string | null;
  readonly hideCollapsedPill?: boolean;
}

/**
 * Pure presentation surface for the Global Inbox Dynamic Island.
 * Decoupled from all domain sources: renders whatever InboxItems are
 * contributed into the active InboxController.
 */
export function GlobalInboxIslandView({
  controller,
  shortcutHint,
  hideCollapsedPill = false,
}: GlobalInboxIslandViewProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);

  const {
    items,
    actionCount,
    noticeCount,
    totalCount,
    countsByCategory,
    isOpen,
    activeFilter,
    focusedItem,
    peekItem,
    open,
    close,
    setFilter,
    focusItem,
    dismissPeek,
    setPeekHovered,
  } = controller;

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        if (focusedItem && totalCount > 1) {
          focusItem(null);
        } else {
          close();
        }
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest('[data-base-ui-portal], [role="menu"], [data-window-drag-strip]')
      ) {
        return;
      }
      close();
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [close, focusItem, focusedItem, isOpen, totalCount]);

  const filteredItems = useMemo(() => filterInboxItems(items, activeFilter), [activeFilter, items]);

  const detailItems = useMemo(() => items.filter((item) => Boolean(item.renderDetail)), [items]);

  const focusedDetailIndex = useMemo(() => {
    if (!focusedItem) return -1;
    return detailItems.findIndex((item) => item.id === focusedItem.id);
  }, [detailItems, focusedItem]);

  const handleOpenFromCapsule = () => {
    // When a single item has an inline detail view and nothing else waits,
    // jump straight into its detail panel in place for 1-click ergonomics.
    if (totalCount === 1 && items[0]?.renderDetail) {
      open({ itemId: items[0].id });
      return;
    }
    open();
  };

  const handleActivateItem = (item: InboxItem) => {
    if (item.renderDetail) {
      focusItem(item.id);
      return;
    }
    if (item.onOpen) {
      close();
      item.onOpen();
    }
  };

  const handleRunAction = (itemId: string, action: InboxAction) => {
    const key = `${itemId}:${action.id}`;
    setBusyActionKey(key);
    Promise.resolve(action.onExecute())
      .catch((error: unknown) => {
        console.error('Failed to execute inbox action', error);
      })
      .finally(() => {
        setBusyActionKey((prev) => (prev === key ? null : prev));
      });
  };

  const handleDismissItem = (item: InboxItem) => {
    if (!item.onDismiss) return;
    const key = `${item.id}:__dismiss__`;
    setBusyActionKey(key);
    Promise.resolve(item.onDismiss())
      .catch((error: unknown) => {
        console.error('Failed to dismiss inbox item', error);
      })
      .finally(() => {
        setBusyActionKey((prev) => (prev === key ? null : prev));
      });
  };

  if (!isOpen) {
    if (hideCollapsedPill) return null;
    const darkIslandClasses = forcedThemeClassNames('dark');
    if (peekItem) {
      const extraCount = Math.max(0, actionCount - 1);
      const peekTone = peekItem.visual.kind === 'icon' ? peekItem.visual.tone : undefined;
      const handleOpenPeek = () => {
        if (peekItem.renderDetail) {
          open({ itemId: peekItem.id });
          return;
        }
        open();
      };
      return (
        <div ref={rootRef} {...stylex.props(styles.anchorOverlay)} data-global-inbox-anchor="">
          <div
            role="status"
            aria-live="polite"
            data-global-inbox-peek={peekItem.id}
            onMouseEnter={() => setPeekHovered(true)}
            onMouseLeave={() => setPeekHovered(false)}
            className={cn(
              stylex.props(styles.peekShell).className,
              ...darkIslandClasses,
              WINDOW_DRAG_EXEMPT_CLASS
            )}
          >
            <button
              type="button"
              data-global-inbox-peek-open=""
              aria-label={`${peekItem.eyebrow}: ${peekItem.title}`}
              onClick={handleOpenPeek}
              {...stylex.props(styles.peekMainBtnInner)}
            >
              {peekItem.visual.kind === 'avatar' ? (
                <img
                  src={peekItem.visual.src}
                  alt=""
                  width={32}
                  height={32}
                  draggable={false}
                  {...stylex.props(styles.peekAvatar, peekItem.visual.cover && styles.avatarCover)}
                />
              ) : (
                <span
                  {...stylex.props(
                    styles.peekIconCircle,
                    peekTone === 'accent' && styles.peekIconAccent,
                    peekTone === 'danger' && styles.peekIconDanger,
                    peekTone === 'success' && styles.peekIconSuccess
                  )}
                  aria-hidden="true"
                >
                  {renderIconGlyph(peekItem.visual.icon, 15)}
                </span>
              )}
              <span {...stylex.props(styles.peekBody)}>
                <span
                  {...stylex.props(
                    styles.peekEyebrow,
                    peekTone === 'accent' && styles.peekEyebrowAccent,
                    peekTone === 'danger' && styles.peekEyebrowDanger,
                    peekTone === 'success' && styles.peekEyebrowSuccess
                  )}
                >
                  <span
                    {...stylex.props(
                      styles.peekDot,
                      peekTone === 'accent' && styles.peekDotAccent,
                      peekTone === 'danger' && styles.peekDotDanger,
                      peekTone === 'success' && styles.peekDotSuccess
                    )}
                    aria-hidden="true"
                  />
                  <span {...stylex.props(styles.peekEyebrowText)}>{peekItem.eyebrow}</span>
                  {extraCount > 0 ? (
                    <span {...stylex.props(styles.peekExtraBadge)}>+{extraCount}</span>
                  ) : null}
                </span>
                <span {...stylex.props(styles.peekTitle)}>{peekItem.title}</span>
              </span>
              <span {...stylex.props(styles.peekActionChip)}>{t('inbox.peek.view', 'View')}</span>
            </button>
            <button
              type="button"
              data-global-inbox-peek-dismiss=""
              aria-label={t('common.dismiss', 'Dismiss')}
              title={t('common.dismiss', 'Dismiss')}
              onClick={dismissPeek}
              {...stylex.props(styles.peekDismissBtn)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      );
    }

    if (actionCount > 0) {
      const countLabel = t('inbox.capsule.actionCount', {
        count: actionCount,
        defaultValue: '{{count}} need you',
      });
      return (
        <div ref={rootRef} {...stylex.props(styles.anchorOverlay)} data-global-inbox-anchor="">
          <button
            type="button"
            onClick={handleOpenFromCapsule}
            aria-expanded={false}
            aria-label={`${t('inbox.title', 'Inbox')} (${actionCount})`}
            data-global-inbox-capsule="alert"
            className={cn(
              stylex.props(styles.capsule).className,
              ...darkIslandClasses,
              WINDOW_DRAG_EXEMPT_CLASS
            )}
          >
            <span {...stylex.props(styles.capsuleDot)} aria-hidden="true" />
            <span {...stylex.props(styles.capsuleCount)}>{countLabel}</span>
            {noticeCount > 0 ? (
              <span {...stylex.props(styles.capsuleNoticeTag)}>+{noticeCount}</span>
            ) : null}
            <ChevronDown size={13} aria-hidden="true" {...stylex.props(styles.capsuleChevron)} />
          </button>
        </div>
      );
    }

    return null;
  }

  // Expanded Detail Mode
  if (focusedItem && focusedItem.renderDetail) {
    const canCycleDetail = detailItems.length > 1;
    const goPrevDetail = () => {
      if (!canCycleDetail) return;
      const idx = (focusedDetailIndex - 1 + detailItems.length) % detailItems.length;
      focusItem(detailItems[idx]?.id ?? null);
    };
    const goNextDetail = () => {
      if (!canCycleDetail) return;
      const idx = (focusedDetailIndex + 1) % detailItems.length;
      focusItem(detailItems[idx]?.id ?? null);
    };
    return (
      <>
        <div
          aria-hidden="true"
          data-global-inbox-backdrop=""
          {...stylex.props(styles.detailBackdrop)}
        >
          <WindowDragStrip />
        </div>
        <div
          ref={rootRef}
          {...stylex.props(styles.anchorOverlay, styles.anchorOverlayExpanded)}
          data-global-inbox-anchor=""
        >
          <div
            role="dialog"
            aria-label={focusedItem.detailTitle || focusedItem.title}
            data-global-inbox-panel="detail"
            className={cn(
              stylex.props(styles.panel, styles.panelDetail).className,
              WINDOW_DRAG_EXEMPT_CLASS
            )}
          >
            <div {...stylex.props(styles.header)}>
              <div {...stylex.props(styles.headerLeft)}>
                <Button
                  icon
                  size="small"
                  variant="ghost"
                  onClick={() => focusItem(null)}
                  title={t('inbox.detail.backToList', 'Back to Inbox')}
                  aria-label={t('inbox.detail.backToList', 'Back to Inbox')}
                  data-global-inbox-back=""
                >
                  <ArrowLeft size={15} aria-hidden="true" />
                </Button>
                <RowVisual visual={focusedItem.visual} />
                <div {...stylex.props(styles.headerDetailMeta)}>
                  <span {...stylex.props(styles.headerDetailEyebrow)}>
                    {canCycleDetail
                      ? `${focusedItem.detailEyebrow || focusedItem.eyebrow} · ${focusedDetailIndex + 1} / ${detailItems.length}`
                      : focusedItem.detailEyebrow || focusedItem.eyebrow}
                  </span>
                  <span {...stylex.props(styles.headerDetailTitle)}>
                    {focusedItem.detailTitle || focusedItem.title}
                  </span>
                </div>
              </div>

              <div {...stylex.props(styles.headerRight)}>
                {focusedItem.onOpen ? (
                  <Button
                    size="small"
                    variant="ghost"
                    onClick={() => {
                      close();
                      focusedItem.onOpen?.();
                    }}
                  >
                    <CornerDownRight size={13} aria-hidden="true" />
                    {focusedItem.openLabel || t('inbox.detail.openSource', 'Open')}
                  </Button>
                ) : null}
                {canCycleDetail ? (
                  <>
                    <Button
                      icon
                      size="small"
                      variant="ghost"
                      onClick={goPrevDetail}
                      title={t('bot.needsYouIsland.prev', 'Previous')}
                      aria-label={t('bot.needsYouIsland.prev', 'Previous')}
                    >
                      <ChevronLeft size={15} aria-hidden="true" />
                    </Button>
                    <Button
                      icon
                      size="small"
                      variant="ghost"
                      onClick={goNextDetail}
                      title={t('bot.needsYouIsland.next', 'Next')}
                      aria-label={t('bot.needsYouIsland.next', 'Next')}
                    >
                      <ChevronRight size={15} aria-hidden="true" />
                    </Button>
                  </>
                ) : null}
                <Button
                  icon
                  size="small"
                  variant="ghost"
                  onClick={close}
                  title={t('common.close', 'Close')}
                  aria-label={t('common.close', 'Close')}
                >
                  <X size={15} aria-hidden="true" />
                </Button>
              </div>
            </div>

            <div {...stylex.props(styles.detailBody)}>
              {focusedItem.renderDetail({
                close,
                backToList: () => focusItem(null),
              })}
            </div>
          </div>
        </div>
      </>
    );
  }

  // Expanded List Mode
  const coreCategoryFilters: Array<{ id: InboxFilter; label: string; count: number }> = [
    { id: 'all', label: t('inbox.filter.all', 'All'), count: totalCount },
    { id: 'action', label: t('inbox.filter.action', 'Needs you'), count: actionCount },
    { id: 'bot', label: t('inbox.filter.bot', 'Bots'), count: countsByCategory.bot ?? 0 },
    {
      id: 'collab',
      label: t('inbox.filter.collab', 'Approvals'),
      count: countsByCategory.collab ?? 0,
    },
    {
      id: 'session',
      label: t('inbox.filter.session', 'Sessions'),
      count: countsByCategory.session ?? 0,
    },
    { id: 'today', label: t('inbox.filter.today', 'Today'), count: countsByCategory.today ?? 0 },
  ];

  // Dynamically expose any custom categories contributed by future/third-party sources.
  const knownIds = new Set(coreCategoryFilters.map((f) => f.id));
  for (const [category, count] of Object.entries(countsByCategory)) {
    if (!knownIds.has(category) && count > 0) {
      coreCategoryFilters.push({ id: category, label: category, count });
    }
  }

  const visibleActionItems = filteredItems.filter((item) => item.urgency === 'action');
  const visibleNoticeItems = filteredItems.filter((item) => item.urgency === 'notice');
  const showGroupedSections =
    activeFilter === 'all' && visibleActionItems.length > 0 && visibleNoticeItems.length > 0;

  return (
    <div
      ref={rootRef}
      {...stylex.props(styles.anchorOverlay, styles.anchorOverlayExpanded)}
      data-global-inbox-anchor=""
    >
      <div
        role="dialog"
        aria-label={t('inbox.title', 'Inbox')}
        data-global-inbox-panel="list"
        className={cn(stylex.props(styles.panel).className, WINDOW_DRAG_EXEMPT_CLASS)}
      >
        <div {...stylex.props(styles.header)}>
          <div {...stylex.props(styles.headerLeft)}>
            <Inbox size={15} aria-hidden="true" />
            <span {...stylex.props(styles.headerTitle)}>{t('inbox.title', 'Inbox')}</span>
            {actionCount > 0 ? (
              <Badge tone="warning">
                {t('inbox.header.actionBadge', {
                  count: actionCount,
                  defaultValue: '{{count}} need you',
                })}
              </Badge>
            ) : (
              <Badge tone="neutral">{t('inbox.header.allCaughtUp', 'All caught up')}</Badge>
            )}
          </div>
          <div {...stylex.props(styles.headerRight)}>
            {shortcutHint ? <Kbd>{shortcutHint}</Kbd> : null}
            <Button
              icon
              size="small"
              variant="ghost"
              onClick={close}
              title={t('common.close', 'Close')}
              aria-label={t('common.close', 'Close')}
            >
              <X size={15} aria-hidden="true" />
            </Button>
          </div>
        </div>

        <div
          {...stylex.props(styles.filterBar)}
          role="tablist"
          aria-label={t('inbox.filter.label', 'Inbox filters')}
        >
          {coreCategoryFilters.map((tab) => {
            const active = activeFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-inbox-filter={tab.id}
                onClick={() => setFilter(tab.id)}
                {...stylex.props(styles.filterPill, active && styles.filterPillActive)}
              >
                {tab.id === 'action' && actionCount > 0 ? (
                  <span {...stylex.props(styles.filterDotWarning)} aria-hidden="true" />
                ) : null}
                <span>{tab.label}</span>
                {tab.count > 0 ? (
                  <span {...stylex.props(styles.filterCount)}>{tab.count}</span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div {...stylex.props(styles.listBody)}>
          {filteredItems.length === 0 ? (
            <div {...stylex.props(styles.emptyState)} data-inbox-empty="">
              <CheckCircle2 size={24} aria-hidden="true" {...stylex.props(styles.emptyIcon)} />
              <span {...stylex.props(styles.emptyTitle)}>
                {activeFilter === 'all'
                  ? t('inbox.empty.title', 'Nothing needs your attention')
                  : t('inbox.empty.filteredTitle', 'Nothing in this view')}
              </span>
              <span {...stylex.props(styles.emptySubtitle)}>
                {t(
                  'inbox.empty.subtitle',
                  'Bot decisions, approval requests, session prompts, unread replies, and Today to-dos will appear here.'
                )}
              </span>
            </div>
          ) : showGroupedSections ? (
            <>
              <div {...stylex.props(styles.section)} data-inbox-section="action">
                <div {...stylex.props(styles.sectionHeading)}>
                  <span>{t('inbox.section.action', 'Needs your action')}</span>
                  <span>{visibleActionItems.length}</span>
                </div>
                <div {...stylex.props(styles.groupCard)}>
                  {visibleActionItems.map((item, idx) => (
                    <InboxRowView
                      key={item.id}
                      item={item}
                      separated={idx > 0}
                      onActivate={handleActivateItem}
                      onRunAction={handleRunAction}
                      busyActionKey={busyActionKey}
                      onDismiss={handleDismissItem}
                    />
                  ))}
                </div>
              </div>
              <div {...stylex.props(styles.section)} data-inbox-section="notice">
                <div {...stylex.props(styles.sectionHeading)}>
                  <span>{t('inbox.section.notice', 'Updates & Today')}</span>
                  <span>{visibleNoticeItems.length}</span>
                </div>
                <div {...stylex.props(styles.groupCard)}>
                  {visibleNoticeItems.map((item, idx) => (
                    <InboxRowView
                      key={item.id}
                      item={item}
                      separated={idx > 0}
                      onActivate={handleActivateItem}
                      onRunAction={handleRunAction}
                      busyActionKey={busyActionKey}
                      onDismiss={handleDismissItem}
                    />
                  ))}
                </div>
              </div>
            </>
          ) : (
            <div {...stylex.props(styles.groupCard)}>
              {filteredItems.map((item, idx) => (
                <InboxRowView
                  key={item.id}
                  item={item}
                  separated={idx > 0}
                  onActivate={handleActivateItem}
                  onRunAction={handleRunAction}
                  busyActionKey={busyActionKey}
                  onDismiss={handleDismissItem}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function useInboxToggleBinding(id: ShortcutCommandId): string | null {
  const subscribe = useCallback((onChange: () => void) => commands.subscribe(onChange), []);
  const binding = useSyncExternalStore(
    subscribe,
    () => commands.getKeybindingsFor(id)[0] ?? '',
    () => ''
  );
  return binding || null;
}

/** Connected Global Inbox Dynamic Island mounted in the workspace shell. */
export function GlobalInboxIsland({ hideCollapsedPill }: { hideCollapsedPill?: boolean } = {}) {
  const controller = useOptionalInbox();
  const binding = useInboxToggleBinding('inbox.toggle');
  if (!controller) return null;
  const shortcutHint = binding ? formatKeyBinding(binding) : null;
  return (
    <GlobalInboxIslandView
      controller={controller}
      shortcutHint={shortcutHint}
      hideCollapsedPill={hideCollapsedPill}
    />
  );
}
