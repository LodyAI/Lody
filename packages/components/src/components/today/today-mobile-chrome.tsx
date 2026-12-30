import * as stylex from '@stylexjs/stylex';
import {
  AlarmClock,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  AtSign,
  CalendarArrowUp,
  CalendarDays,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  CornerDownLeft,
  ExternalLink,
  IndentDecrease,
  IndentIncrease,
  KeyboardOff,
  Link2,
  ImageOff,
  ImagePlus,
  ListChecks,
  Mail,
  MailOpen,
  Maximize2,
  MessageSquarePlus,
  MoreHorizontal,
  Redo2,
  Square,
  SquareCheck,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { pickTodayImageFiles } from './today-image-assets';
import {
  TODAY_MENTION_CHAR,
  getServerNow,
  type SessionId,
  type TodayDate,
  type TodayNodeId,
} from '@lody/shared';
import { buildSessionLink } from '@lody/shared/session-link';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from '@/ui/drawer';
import {
  MobileSessionMenuSheet,
  type MobileSessionMenuAction,
} from '@/components/mobile/mobile-session-menu-sheet';
import { MobileLaterSheet } from '@/components/mobile/mobile-later-sheet';
import { useFoldAwareSheetHeight } from '@/components/mobile/use-vertical-division';
import { isAndroidRuntimeEnvironment, isNativeAppShell } from '@/lib/native-platform';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { writeTextToClipboard } from '@/lib/clipboard';
import { toast } from '@/lib/toast';
import type { WorkspaceMember } from '@/hooks/use-workspace-members';
import { UserAvatar } from '../user-avatar';
import type { TodayPageStore } from '@/lib/today/today-page-store';
import { useTodayEditor } from './editor/today-editor-context';
import type { TodayEditorController } from './editor/today-editor-controller';
import { topLevelSelection } from './editor/block-selection';
import { localTodayDate, todayDateToLocalDate } from './today-stream';
import {
  TodayStatusGlyph,
  todayStatusLabel,
  useTodaySessionDisplay,
} from './today-session-mention';
import type { TodayMentionStatusActions } from './today-mention-status-menu';
import type { TodayCrumb } from './today-breadcrumb';
import { todayOutline } from './outline.stylex';

export function useMobileVisualViewportInset(): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    if (typeof window === 'undefined' || isNativeAppShell() || isAndroidRuntimeEnvironment()) {
      return undefined;
    }
    const vv = window.visualViewport;
    if (!vv) return undefined;
    let raf1 = 0;
    let raf2 = 0;
    const measure = () => {
      const next = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      setInset((prev) => (Math.abs(prev - next) <= 1 ? prev : next));
    };
    const schedule = () => {
      measure();
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      // iOS standalone PWA can transiently report offsetTop=0 on the first tick.
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(measure);
      });
    };
    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
    schedule();
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      vv.removeEventListener('resize', schedule);
      vv.removeEventListener('scroll', schedule);
    };
  }, []);
  return inset;
}

const styles = stylex.create({
  headerWrap: {
    flexShrink: 0,
    backgroundColor: colors.background,
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    paddingTop: 'var(--safe-area-top, 0px)',
    zIndex: 20,
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 0,
    height: 48,
    paddingInline: todayOutline.mobileChromeInset,
  },
  navBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    minWidth: 40,
    height: 40,
    paddingInline: 0,
    borderWidth: 0,
    borderRadius: radius.medium,
    background: { default: 'none', ':active': colors.hoverFill },
    color: colors.label,
    fontSize: text.headlineSize,
    fontWeight: 400,
    cursor: 'pointer',
    flexShrink: 0,
    WebkitTapHighlightColor: 'transparent',
  },
  navTextBtn: { paddingInline: 10 },
  backWithLabel: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'flex-start',
    paddingInlineStart: 8,
    paddingInlineEnd: space[2],
    color: colors.accent,
  },
  backLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  navBtnDisabled: {
    opacity: 0.35,
    pointerEvents: 'none',
  },
  navDoneBtn: {
    color: colors.accent,
    fontWeight: 600,
  },
  titleBtn: {
    flex: 1,
    minWidth: 0,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    height: 40,
    paddingInline: 2,
    borderWidth: 0,
    background: 'none',
    color: colors.label,
    fontSize: text.headlineSize,
    fontWeight: 600,
    textAlign: 'start',
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
  },
  titleText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  trailing: {
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  memberBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
    backgroundColor: `color-mix(in srgb, ${colors.accent} 10%, transparent)`,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  memberBannerInfo: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.label,
  },
  memberBannerName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  myTodayBtn: {
    flexShrink: 0,
    height: 28,
    paddingInline: space[2],
    borderRadius: radius.full,
    borderWidth: 0,
    backgroundColor: colors.accent,
    color: colors.onAccent,
    fontSize: text.captionSize,
    fontWeight: 600,
    cursor: 'pointer',
  },
  keyboardBar: {
    position: 'fixed',
    left: 0,
    right: 0,
    zIndex: 55,
    height: 44,
    display: 'flex',
    alignItems: 'center',
    backgroundColor: colors.raisedBackground,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    boxShadow: '0 -2px 10px rgb(0 0 0 / 0.08)',
  },
  keyboardScroll: {
    flex: 1,
    minWidth: 0,
    height: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: 0,
    overflowX: 'auto',
    paddingInline: space[1],
    scrollbarWidth: 'none',
    '::-webkit-scrollbar': { display: 'none' },
  },
  fadeEnd: {
    maskImage: 'linear-gradient(to right, black calc(100% - 40px), transparent)',
    WebkitMaskImage: 'linear-gradient(to right, black calc(100% - 40px), transparent)',
  },
  fadeStart: {
    maskImage: 'linear-gradient(to left, black calc(100% - 40px), transparent)',
    WebkitMaskImage: 'linear-gradient(to left, black calc(100% - 40px), transparent)',
  },
  fadeBoth: {
    maskImage:
      'linear-gradient(to right, transparent, black 40px, black calc(100% - 40px), transparent)',
    WebkitMaskImage:
      'linear-gradient(to right, transparent, black 40px, black calc(100% - 40px), transparent)',
  },
  toolBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    width: 44,
    height: 38,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    background: { default: 'none', ':active': colors.hoverFill },
    color: colors.label,
    fontSize: text.subheadlineSize,
    fontWeight: 500,
    cursor: 'pointer',
    flexShrink: 0,
    whiteSpace: 'nowrap',
    WebkitTapHighlightColor: 'transparent',
  },
  toolBtnLabelled: { width: 'auto', paddingInline: 10, height: 30, borderRadius: radius.full },
  toolBtnAccent: {
    backgroundColor: `color-mix(in srgb, ${colors.accent} 14%, transparent)`,
    color: colors.accent,
  },
  toolDivider: {
    width: 1,
    height: 20,
    backgroundColor: colors.separator,
    flexShrink: 0,
    marginInline: space[1],
  },
  dismissSlot: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    height: 24,
    paddingInline: 2,
    borderLeftWidth: 1,
    borderLeftStyle: 'solid',
    borderLeftColor: colors.separator,
  },
  batchBar: {
    position: 'fixed',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 50,
    paddingBottom: 'var(--safe-area-bottom, 0px)',
    backgroundColor: colors.raisedBackground,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    boxShadow: shadow.popover,
  },
  batchScroll: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingInline: space[1],
    paddingBlock: space[2],
    overflowX: 'auto',
    scrollbarWidth: 'none',
  },
  batchBtn: {
    display: 'inline-flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    flex: '1 1 0',
    minWidth: 36,
    height: 44,
    paddingInline: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    background: 'none',
    color: colors.label,
    fontSize: text.captionSize,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
  },
  batchBtnDestructive: {
    color: colors.destructive,
  },
  batchBtnDisabled: {
    opacity: 0.35,
    pointerEvents: 'none',
  },
  sheetContent: {
    height: 'auto',
    maxHeight: '85dvh',
  },
  sheetBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingInline: space[4],
    paddingBottom: 'calc(16px + var(--safe-area-bottom, 0px))',
  },
  sheetTitle: {
    paddingInline: space[4],
    paddingTop: space[1],
    paddingBottom: space[3],
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    textAlign: 'start',
  },
  quickJumpRow: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, 1fr)',
    gap: space[2],
  },
  quickJumpPill: {
    height: 36,
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: 'transparent', ':active': colors.hoverFill },
    color: colors.label,
    fontSize: text.bodySize,
    fontWeight: 500,
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
  },
  quickJumpPillActive: {
    borderColor: `color-mix(in srgb, ${colors.accent} 55%, transparent)`,
    color: colors.accent,
    fontWeight: 600,
    backgroundColor: `color-mix(in srgb, ${colors.accent} 10%, transparent)`,
  },
  calendarHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    height: 36,
    marginTop: space[1],
    paddingInlineStart: space[1],
    fontSize: text.headlineSize,
    fontWeight: 600,
    color: colors.label,
  },
  calendarArrows: { display: 'flex', alignItems: 'center', gap: space[1] },
  calendarGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(7, 1fr)',
    rowGap: 2,
    justifyItems: 'center',
  },
  weekday: {
    width: '100%',
    height: 28,
    lineHeight: '28px',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.tertiaryLabel,
    textAlign: 'center',
  },
  dayCell: {
    position: 'relative',
    width: 40,
    height: 40,
    padding: 0,
    borderRadius: radius.full,
    borderWidth: 0,
    backgroundColor: { default: 'transparent', ':active': colors.hoverFill },
    color: colors.label,
    fontSize: text.headlineSize,
    lineHeight: 1,
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    WebkitTapHighlightColor: 'transparent',
  },
  dayOutside: {
    color: colors.tertiaryLabel,
    opacity: 0.6,
  },
  dayToday: {
    color: colors.accent,
    fontWeight: 600,
  },
  daySelected: {
    backgroundColor: colors.accent,
    color: colors.onAccent,
    fontWeight: 600,
  },
  dayMark: {
    position: 'absolute',
    bottom: 5,
    left: '50%',
    width: 4,
    height: 4,
    marginLeft: -2,
    borderRadius: radius.full,
    backgroundColor: colors.tertiaryLabel,
  },
  dayMarkSelected: { backgroundColor: colors.onAccent, opacity: 0.85 },
  mentionHead: { display: 'flex', flexDirection: 'column', gap: space[1] },
  mentionStatusLine: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  mentionTitle: {
    fontSize: text.headlineSize,
    fontWeight: 600,
    color: colors.label,
    lineHeight: '24px',
    wordBreak: 'break-word',
  },
  statusGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(72px, 1fr))',
    gap: space[2],
  },
  statusChipBtn: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[1.5],
    height: 68,
    paddingInline: space[1],
    borderRadius: radius.large,
    borderWidth: 0,
    backgroundColor: { default: colors.hoverFill, ':active': colors.selectedFill },
    color: colors.label,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
  },
  mentionPrimaryActions: {
    display: 'flex',
    gap: space[2],
  },
  primaryOpenBtn: {
    flex: 1,
    height: 48,
    borderRadius: radius.large,
    borderWidth: 0,
    backgroundColor: colors.accent,
    color: colors.onAccent,
    fontSize: text.headlineSize,
    fontWeight: 600,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    cursor: 'pointer',
    opacity: { default: 1, ':active': 0.85 },
    WebkitTapHighlightColor: 'transparent',
  },
  secondaryCopyBtn: {
    height: 48,
    paddingInline: space[4],
    borderRadius: radius.large,
    borderWidth: 0,
    backgroundColor: { default: colors.hoverFill, ':active': colors.selectedFill },
    color: colors.label,
    fontSize: text.headlineSize,
    fontWeight: 600,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[1.5],
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
  },
  ancestorList: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  ancestorRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: 44,
    paddingInline: space[3],
    borderRadius: radius.medium,
    borderWidth: 0,
    background: 'none',
    color: colors.label,
    fontSize: text.subheadlineSize,
    textAlign: 'start',
    cursor: 'pointer',
  },
});

export function TodayMobileHeader(props: {
  title: string;
  backLabel?: string;
  isFocus: boolean;
  onBack: () => void;
  onLongPressBack?: () => void;
  onOpenCalendar: () => void;
  onOpenMore: () => void;
  viewingMember?: { userId: string; name: string; image?: string | null } | null;
  onReturnToMyToday?: () => void;
}) {
  const { t } = useTranslation();
  const controller = useTodayEditor();
  const active = controller?.getActive() ?? null;
  const selection = controller?.isMultiSelecting() ? controller.getBlockSelection() : null;
  useSyncExternalStore(
    active?.store.subscribe ?? noopSubscribe,
    active?.store.getSnapshot ?? noSnapshot
  );
  const canUndo = controller?.canUndo() ?? false;
  const canRedo = controller?.canRedo() ?? false;
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressed = useRef(false);

  const clearHold = () => {
    if (holdTimer.current !== null) {
      clearTimeout(holdTimer.current);
      holdTimer.current = null;
    }
  };

  return (
    <div {...stylex.props(styles.headerWrap)} data-testid="today-mobile-header">
      {selection ? (
        <div {...stylex.props(styles.headerRow)}>
          <button
            type="button"
            {...stylex.props(styles.navBtn, styles.navTextBtn)}
            onClick={() => controller?.clearBlockSelection()}
          >
            <X size={18} />
            <span>{t('common.cancel', 'Cancel')}</span>
          </button>
          <span {...stylex.props(styles.titleBtn)}>
            <span {...stylex.props(styles.titleText)}>
              {t('today.mobile.selectedCount', '{{count}} selected', {
                count: selection.ids.length,
              })}
            </span>
          </span>
          <button
            type="button"
            {...stylex.props(styles.navBtn, styles.navTextBtn, styles.navDoneBtn)}
            onClick={() => controller?.selectAllInDay(selection.store)}
          >
            {t('today.mobile.selectAll', 'Select all')}
          </button>
        </div>
      ) : (
        <div {...stylex.props(styles.headerRow)}>
          <button
            type="button"
            {...stylex.props(styles.navBtn, props.isFocus && styles.backWithLabel)}
            aria-label={props.backLabel ?? t('common.back', 'Back')}
            data-testid="today-mobile-back"
            onPointerDown={() => {
              longPressed.current = false;
              if (!props.isFocus || !props.onLongPressBack) return;
              clearHold();
              holdTimer.current = setTimeout(() => {
                holdTimer.current = null;
                longPressed.current = true;
                props.onLongPressBack?.();
              }, 420);
            }}
            onPointerUp={clearHold}
            onPointerCancel={clearHold}
            onPointerLeave={clearHold}
            onClick={() => {
              if (longPressed.current) {
                longPressed.current = false;
                return;
              }
              props.onBack();
            }}
          >
            <ChevronLeft size={24} strokeWidth={2} style={{ flexShrink: 0 }} />
            {props.isFocus && props.backLabel ? (
              <span {...stylex.props(styles.backLabel)}>{props.backLabel}</span>
            ) : null}
          </button>

          {props.isFocus ? null : (
            <button
              type="button"
              {...stylex.props(styles.titleBtn)}
              onClick={props.onOpenCalendar}
              data-testid="today-mobile-title-calendar"
            >
              <span {...stylex.props(styles.titleText)}>{props.title}</span>
              <ChevronDown size={15} strokeWidth={2} style={{ flexShrink: 0, opacity: 0.65 }} />
            </button>
          )}

          <div {...stylex.props(styles.trailing)}>
            {active ? (
              <>
                <button
                  type="button"
                  {...stylex.props(styles.navBtn, !canUndo && styles.navBtnDisabled)}
                  aria-label={t('common.undo', 'Undo')}
                  data-testid="today-mobile-undo"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => controller?.undo()}
                >
                  <Undo2 size={20} strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  {...stylex.props(styles.navBtn, !canRedo && styles.navBtnDisabled)}
                  aria-label={t('common.redo', 'Redo')}
                  data-testid="today-mobile-redo"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => controller?.redo()}
                >
                  <Redo2 size={20} strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  {...stylex.props(styles.navBtn, styles.navTextBtn, styles.navDoneBtn)}
                  data-testid="today-mobile-done"
                  onClick={() => controller?.deactivate()}
                >
                  {t('common.done', 'Done')}
                </button>
              </>
            ) : (
              <>
                {!props.isFocus ? (
                  <button
                    type="button"
                    {...stylex.props(styles.navBtn)}
                    aria-label={t('today.calendar', 'Pick a date')}
                    onClick={props.onOpenCalendar}
                  >
                    <CalendarDays size={20} strokeWidth={1.75} />
                  </button>
                ) : null}
                <button
                  type="button"
                  {...stylex.props(styles.navBtn)}
                  aria-label={t('today.more', 'More')}
                  data-testid="today-mobile-more"
                  onClick={props.onOpenMore}
                >
                  <MoreHorizontal size={20} strokeWidth={1.75} />
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {props.viewingMember ? (
        <div {...stylex.props(styles.memberBanner)} data-testid="today-mobile-member-banner">
          <div {...stylex.props(styles.memberBannerInfo)}>
            <UserAvatar
              user={{
                id: props.viewingMember.userId,
                name: props.viewingMember.name,
                image: props.viewingMember.image,
              }}
              size="mini"
            />
            <span {...stylex.props(styles.memberBannerName)}>
              {t('today.memberTitle', '{{name}}’s Today', { name: props.viewingMember.name })}
            </span>
          </div>
          {props.onReturnToMyToday ? (
            <button
              type="button"
              {...stylex.props(styles.myTodayBtn)}
              onClick={props.onReturnToMyToday}
            >
              {t('today.mobile.myToday', 'My Today')}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function TodayMobileKeyboardBar(props: {
  onConvert: (store: TodayPageStore, nodeId: TodayNodeId) => void;
  onOpenNodeMenu: (store: TodayPageStore, nodeId: TodayNodeId, anchor: HTMLElement) => void;
  onOpenMentionSheet: (sessionId: SessionId) => void;
}) {
  const { t } = useTranslation();
  const controller = useTodayEditor();
  const vvInset = useMobileVisualViewportInset();
  const active = controller?.getActive() ?? null;
  const selectedMention = controller?.getSelectedMention() ?? null;
  const [edges, setEdges] = useState({ start: false, end: false });
  const measureEdges = (element: HTMLElement | null) => {
    if (!element) return;
    const start = element.scrollLeft > 1;
    const end = element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
    setEdges((previous) =>
      previous.start === start && previous.end === end ? previous : { start, end }
    );
  };
  if (!controller || !active) return null;

  const node = active.store.outline.getNode(active.nodeId);
  const canConvert = !!node && node.text.replaceAll(TODAY_MENTION_CHAR, '').trim().length > 0;
  const isAndroid = isAndroidRuntimeEnvironment();
  const keepFocus = (event: React.PointerEvent | React.MouseEvent) => {
    event.preventDefault();
  };

  return (
    <div
      role="toolbar"
      aria-label={t('today.mobile.outlineToolbar', 'Outline formatting')}
      data-testid="today-mobile-keyboard-bar"
      {...stylex.props(styles.keyboardBar)}
      style={{
        bottom:
          vvInset > 0
            ? `calc(var(--native-keyboard-height, 0px) + ${vvInset}px)`
            : 'var(--native-keyboard-height, 0px)',
      }}
    >
      <div
        ref={measureEdges}
        onScroll={(event) => measureEdges(event.currentTarget)}
        {...stylex.props(
          styles.keyboardScroll,
          edges.end && !edges.start && styles.fadeEnd,
          edges.start && !edges.end && styles.fadeStart,
          edges.start && edges.end && styles.fadeBoth
        )}
      >
        {selectedMention?.kind === 'session' ? (
          <>
            <button
              type="button"
              {...stylex.props(styles.toolBtn, styles.toolBtnLabelled, styles.toolBtnAccent)}
              data-testid="today-mobile-mention-open"
              onMouseDown={keepFocus}
              onClick={() => controller.onOpenSession?.(selectedMention.id)}
            >
              <ExternalLink size={14} strokeWidth={2} aria-hidden />
              <span>{t('today.mobile.openMention', 'Open')}</span>
            </button>
            <button
              type="button"
              {...stylex.props(styles.toolBtn, styles.toolBtnLabelled, styles.toolBtnAccent)}
              data-testid="today-mobile-mention-status"
              onMouseDown={keepFocus}
              onClick={() => props.onOpenMentionSheet(selectedMention.id as SessionId)}
            >
              <span>{t('today.mobile.mentionStatus', 'Status')}</span>
            </button>
            <span {...stylex.props(styles.toolDivider)} />
          </>
        ) : null}

        <button
          type="button"
          {...stylex.props(styles.toolBtn)}
          aria-label={t('today.mobile.indent', 'Indent')}
          data-testid="today-mobile-indent"
          onMouseDown={keepFocus}
          onClick={() => controller.runActiveIntent('indent')}
        >
          <IndentIncrease size={20} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          {...stylex.props(styles.toolBtn)}
          aria-label={t('today.mobile.outdent', 'Outdent')}
          data-testid="today-mobile-outdent"
          onMouseDown={keepFocus}
          onClick={() => controller.runActiveIntent('outdent')}
        >
          <IndentDecrease size={20} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          {...stylex.props(styles.toolBtn)}
          aria-label={t('today.todo.make', 'Turn into to-do')}
          data-testid="today-mobile-todo"
          onMouseDown={keepFocus}
          onClick={() => controller.runActiveIntent('cycle-todo')}
        >
          <CheckSquare size={20} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          {...stylex.props(styles.toolBtn)}
          aria-label={t('today.pickMention', 'Mention')}
          data-testid="today-mobile-mention"
          onMouseDown={keepFocus}
          onClick={() => controller.triggerMentionPicker()}
        >
          <AtSign size={20} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          {...stylex.props(styles.toolBtn)}
          aria-label={t('today.mobile.moveUp', 'Move up')}
          data-testid="today-mobile-move-up"
          onMouseDown={keepFocus}
          onClick={() => controller.runActiveIntent('move-up')}
        >
          <ArrowUp size={20} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          {...stylex.props(styles.toolBtn)}
          aria-label={t('today.mobile.moveDown', 'Move down')}
          data-testid="today-mobile-move-down"
          onMouseDown={keepFocus}
          onClick={() => controller.runActiveIntent('move-down')}
        >
          <ArrowDown size={20} strokeWidth={1.75} />
        </button>

        <span {...stylex.props(styles.toolDivider)} />

        <button
          type="button"
          {...stylex.props(styles.toolBtn)}
          aria-label={t('today.mobile.newline', 'Line break')}
          data-testid="today-mobile-newline"
          onMouseDown={keepFocus}
          onClick={() => controller.insertNewline()}
        >
          <CornerDownLeft size={20} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          {...stylex.props(styles.toolBtn)}
          aria-label={t('today.zoomIn', 'Zoom in')}
          data-testid="today-mobile-zoom"
          onMouseDown={keepFocus}
          onClick={() => controller.onZoom?.(active.store, active.nodeId)}
        >
          <Maximize2 size={20} strokeWidth={1.75} />
        </button>
        {node?.hasChildren ? (
          <button
            type="button"
            {...stylex.props(styles.toolBtn)}
            aria-label={
              node.collapsed ? t('today.expand', 'Expand') : t('today.collapse', 'Collapse')
            }
            onMouseDown={keepFocus}
            onClick={() => controller.runActiveIntent('toggle-fold')}
          >
            {node.collapsed ? (
              <ChevronsUpDown size={20} strokeWidth={1.75} />
            ) : (
              <ChevronsDownUp size={20} strokeWidth={1.75} />
            )}
          </button>
        ) : null}
        <button
          type="button"
          {...stylex.props(styles.toolBtn, !canConvert && styles.navBtnDisabled)}
          aria-label={t('today.convertToTask', 'Convert to task')}
          data-testid="today-mobile-convert"
          onMouseDown={keepFocus}
          onClick={() => {
            if (canConvert) props.onConvert(active.store, active.nodeId);
          }}
        >
          <MessageSquarePlus size={20} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          {...stylex.props(styles.toolBtn)}
          aria-label={t('today.mobile.selectBlocks', 'Select')}
          onMouseDown={keepFocus}
          onClick={() => controller.runActiveIntent('block-select')}
        >
          <ListChecks size={20} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          {...stylex.props(styles.toolBtn)}
          aria-label={t('today.nodeMenu', 'Node actions')}
          onMouseDown={keepFocus}
          onClick={(event) =>
            props.onOpenNodeMenu(active.store, active.nodeId, event.currentTarget)
          }
        >
          <MoreHorizontal size={20} strokeWidth={1.75} />
        </button>
      </div>

      {!isAndroid ? (
        <div {...stylex.props(styles.dismissSlot)}>
          <button
            type="button"
            {...stylex.props(styles.toolBtn)}
            aria-label={t('today.mobile.dismissKeyboard', 'Hide keyboard')}
            data-testid="today-mobile-dismiss-keyboard"
            onClick={() => controller.deactivate()}
          >
            <KeyboardOff size={20} strokeWidth={1.75} />
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function TodayMobileBatchBar(props: {
  onConvert: (store: TodayPageStore, nodeId: TodayNodeId) => void;
}) {
  const { t } = useTranslation();
  const controller = useTodayEditor();
  const selection = controller?.isMultiSelecting() ? controller.getBlockSelection() : null;
  const snapshot = useSyncExternalStore(
    selection?.store.subscribe ?? noopSubscribe,
    selection?.store.getSnapshot ?? noSnapshot
  );
  if (!controller || !selection) return null;
  const { store } = selection;
  const visible = snapshot?.visible ?? [];
  const roots = topLevelSelection(visible, selection.ids);
  const root = roots.length === 1 ? store.outline.getNode(roots[0]!) : undefined;
  const canConvert = !!root && root.text.replaceAll(TODAY_MENTION_CHAR, '').trim().length > 0;

  return (
    <div
      role="toolbar"
      aria-label={t('today.selectionActions', 'Selected nodes')}
      data-testid="today-mobile-batch-bar"
      {...stylex.props(styles.batchBar)}
    >
      <div {...stylex.props(styles.batchScroll)}>
        <button
          type="button"
          {...stylex.props(styles.batchBtn)}
          onClick={() => controller.cycleSelectionTodo()}
        >
          <CheckSquare size={18} strokeWidth={1.75} />
          <span>{t('today.mobile.todoShort', 'To-do')}</span>
        </button>
        <button
          type="button"
          {...stylex.props(styles.batchBtn)}
          onClick={() => controller.runSelectionMove('indent')}
        >
          <IndentIncrease size={18} strokeWidth={1.75} />
          <span>{t('today.mobile.indent', 'Indent')}</span>
        </button>
        <button
          type="button"
          {...stylex.props(styles.batchBtn)}
          onClick={() => controller.runSelectionMove('outdent')}
        >
          <IndentDecrease size={18} strokeWidth={1.75} />
          <span>{t('today.mobile.outdent', 'Outdent')}</span>
        </button>
        <button
          type="button"
          {...stylex.props(styles.batchBtn)}
          onClick={() => controller.runSelectionMove('move-up')}
        >
          <ArrowUp size={18} strokeWidth={1.75} />
          <span>{t('today.mobile.moveUpShort', 'Up')}</span>
        </button>
        <button
          type="button"
          {...stylex.props(styles.batchBtn)}
          onClick={() => controller.runSelectionMove('move-down')}
        >
          <ArrowDown size={18} strokeWidth={1.75} />
          <span>{t('today.mobile.moveDownShort', 'Down')}</span>
        </button>
        <button
          type="button"
          {...stylex.props(styles.batchBtn, !canConvert && styles.batchBtnDisabled)}
          disabled={!canConvert}
          onClick={() => root && props.onConvert(store, root.id)}
        >
          <MessageSquarePlus size={18} strokeWidth={1.75} />
          <span>{t('today.mobile.convertShort', 'Task')}</span>
        </button>
        {controller.canMoveToToday(store) ? (
          <button
            type="button"
            aria-label={t('today.moveToToday', 'Move to today')}
            {...stylex.props(styles.batchBtn)}
            onClick={() => void controller.moveSelectionToToday()}
          >
            <CalendarArrowUp size={18} strokeWidth={1.75} />
            <span>{t('today.mobile.moveToTodayShort', 'Today')}</span>
          </button>
        ) : null}
        <button
          type="button"
          {...stylex.props(styles.batchBtn)}
          onClick={() => {
            if (controller.copySelection() === 0) toast.success(t('common.copied', 'Copied'));
            controller.clearBlockSelection();
          }}
        >
          <Copy size={18} strokeWidth={1.75} />
          <span>{t('common.copy', 'Copy')}</span>
        </button>
        <button
          type="button"
          {...stylex.props(styles.batchBtn, styles.batchBtnDestructive)}
          onClick={() => controller.deleteSelection()}
        >
          <Trash2 size={18} strokeWidth={1.75} />
          <span>{t('common.delete', 'Delete')}</span>
        </button>
      </div>
    </div>
  );
}

export function TodayMobileCalendarSheet(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  today: TodayDate;
  selected: TodayDate;
  registered: readonly TodayDate[];
  language: string;
  onPick: (date: TodayDate) => void;
}) {
  const { t } = useTranslation();
  const [month, setMonth] = useState(() => todayDateToLocalDate(props.selected));
  const maxHeight = useFoldAwareSheetHeight(85, false);
  useEffect(() => {
    if (props.open) setMonth(todayDateToLocalDate(props.selected));
  }, [props.open, props.selected]);

  const marked = useMemo(() => new Set(props.registered), [props.registered]);
  const cells = useMemo(() => buildMonthCells(month), [month]);
  const locale = toIntlLocaleOrEn(props.language);
  const weekdayFormat = useMemo(
    () => new Intl.DateTimeFormat(locale, { weekday: 'narrow' }),
    [locale]
  );
  const monthFormat = useMemo(
    () => new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }),
    [locale]
  );

  const todayDateObj = todayDateToLocalDate(props.today);
  const yesterday = localTodayDate(
    new Date(todayDateObj.getFullYear(), todayDateObj.getMonth(), todayDateObj.getDate() - 1)
  );
  const tomorrow = localTodayDate(
    new Date(todayDateObj.getFullYear(), todayDateObj.getMonth(), todayDateObj.getDate() + 1)
  );

  const choose = (date: TodayDate) => {
    props.onOpenChange(false);
    props.onPick(date);
  };

  return (
    <Drawer open={props.open} onOpenChange={props.onOpenChange}>
      <DrawerContent style={{ maxHeight }} xstyle={styles.sheetContent}>
        <DrawerTitle xstyle={styles.sheetTitle}>{t('today.calendar', 'Pick a date')}</DrawerTitle>
        <DrawerDescription visuallyHidden>{t('today.calendar', 'Pick a date')}</DrawerDescription>
        <div {...stylex.props(styles.sheetBody)}>
          <div {...stylex.props(styles.quickJumpRow)}>
            {(
              [
                [yesterday, t('today.mobile.yesterday', 'Yesterday')],
                [props.today, t('today.title', 'Today')],
                [tomorrow, t('today.mobile.tomorrow', 'Tomorrow')],
              ] as const
            ).map(([date, label]) => (
              <button
                key={date}
                type="button"
                {...stylex.props(
                  styles.quickJumpPill,
                  props.selected === date && styles.quickJumpPillActive
                )}
                onClick={() => choose(date)}
              >
                {label}
              </button>
            ))}
          </div>

          <div {...stylex.props(styles.calendarHead)}>
            <span>{monthFormat.format(month)}</span>
            <span {...stylex.props(styles.calendarArrows)}>
              <Button
                variant="ghost"
                size="medium"
                icon
                aria-label={t('today.previousMonth', 'Previous month')}
                onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
              >
                <ChevronLeft size={18} />
              </Button>
              <Button
                variant="ghost"
                size="medium"
                icon
                aria-label={t('today.nextMonth', 'Next month')}
                onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
              >
                <ChevronRight size={18} />
              </Button>
            </span>
          </div>

          <div {...stylex.props(styles.calendarGrid)}>
            {cells.slice(0, 7).map((cell) => (
              <span key={`w${cell.getDay()}`} {...stylex.props(styles.weekday)}>
                {weekdayFormat.format(cell)}
              </span>
            ))}
            {cells.map((cell) => {
              const date = localTodayDate(cell);
              return (
                <button
                  type="button"
                  key={date}
                  {...stylex.props(
                    styles.dayCell,
                    cell.getMonth() !== month.getMonth() && styles.dayOutside,
                    date === props.today && styles.dayToday,
                    date === props.selected && styles.daySelected
                  )}
                  aria-pressed={date === props.selected}
                  onClick={() => choose(date)}
                >
                  {cell.getDate()}
                  {marked.has(date) ? (
                    <span
                      {...stylex.props(
                        styles.dayMark,
                        date === props.selected && styles.dayMarkSelected
                      )}
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

export function TodayMobileMoreSheet(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  members: readonly WorkspaceMember[];
  isMultiMember: boolean;
  currentMemberId: string;
  onSelectMember: (userId: string) => void;
  onCopyLink: () => void;
}) {
  const { t } = useTranslation();
  const actions: MobileSessionMenuAction[] = [
    {
      id: 'copy-link',
      icon: <Link2 size={16} />,
      label: t('today.copyLink', 'Copy link'),
      onClick: props.onCopyLink,
    },
  ];
  return (
    <MobileSessionMenuSheet
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={t('today.nav', 'Today')}
      infoRows={[]}
      owner={
        props.isMultiMember
          ? {
              members: props.members.map((member) => ({
                userId: member.userId,
                name: member.name,
                image: member.image,
              })),
              ownerUserId: props.currentMemberId,
              onSelect: props.onSelectMember,
            }
          : undefined
      }
      actions={actions}
    />
  );
}

export function TodayMobileNodeMenuSheet(props: {
  store: TodayPageStore;
  nodeId: TodayNodeId;
  controller: TodayEditorController;
  onConvert: () => void;
  onClose: (keepSelection: boolean) => void;
}) {
  const { t } = useTranslation();
  const { store, nodeId, controller } = props;
  const actionClosed = useRef(false);
  const close = (keepSelection: boolean) => {
    actionClosed.current = true;
    props.onClose(keepSelection);
  };
  const node = store.outline.getNode(nodeId);
  if (!node) return null;
  const canConvert = node.text.replaceAll(TODAY_MENTION_CHAR, '').trim().length > 0;
  const isZoomRoot = controller.zoomRoot(store) === nodeId;
  const todo =
    node.todo === undefined
      ? { icon: <Square size={16} />, label: t('today.todo.make', 'Turn into to-do') }
      : node.todo === 'todo'
        ? { icon: <SquareCheck size={16} />, label: t('today.todo.markDone', 'Mark as done') }
        : { icon: <Type size={16} />, label: t('today.todo.clear', 'Back to plain text') };

  const actions: MobileSessionMenuAction[] = [
    ...(!isZoomRoot
      ? [
          {
            id: 'zoom',
            icon: <Maximize2 size={16} />,
            label: t('today.zoomIn', 'Zoom in'),
            onClick: () => {
              close(false);
              controller.onZoom?.(store, nodeId);
            },
          },
        ]
      : []),
    ...(node.block || controller.readOnly
      ? []
      : [
          {
            id: 'todo',
            icon: todo.icon,
            label: todo.label,
            onClick: () => {
              controller.cycleNodeTodo(store, nodeId);
              close(false);
            },
          },
        ]),
    {
      id: 'convert',
      icon: <MessageSquarePlus size={16} />,
      label: t('today.convertToTask', 'Convert to task'),
      disabled: !canConvert,
      onClick: () => {
        close(true);
        props.onConvert();
      },
    },
    ...(!isZoomRoot && controller.canMoveToToday(store)
      ? [
          {
            id: 'move-to-today',
            icon: <CalendarArrowUp size={16} />,
            label: t('today.moveToToday', 'Move to today'),
            onClick: () => {
              close(false);
              void controller.moveToToday(store, [nodeId]).then((moved) => {
                if (moved.length > 0) toast.success(t('today.movedToToday', 'Moved to today'));
              });
            },
          },
        ]
      : []),
    ...(!isZoomRoot
      ? [
          {
            id: 'select',
            icon: <ListChecks size={16} />,
            label: t('today.mobile.selectBlocks', 'Select'),
            separatorBefore: true,
            onClick: () => {
              close(true);
              controller.beginMultiSelect(store, [nodeId]);
            },
          },
        ]
      : []),
    ...(controller.imageEnv && !node.block
      ? [
          node.image
            ? {
                id: 'remove-image',
                icon: <ImageOff size={16} />,
                label: t('today.image.remove', 'Remove image'),
                onClick: () => {
                  close(false);
                  controller.removeNodeImage(store, nodeId);
                },
              }
            : {
                id: 'add-image',
                icon: <ImagePlus size={16} />,
                label: t('today.image.add', 'Add image…'),
                onClick: () => {
                  close(false);
                  void pickTodayImageFiles().then((files) =>
                    controller.insertImages(store, nodeId, files)
                  );
                },
              },
        ]
      : []),
    {
      id: 'copy-link',
      icon: <Link2 size={16} />,
      label: t('today.copyLink', 'Copy link'),
      separatorBefore: isZoomRoot,
      onClick: () => {
        close(false);
        void controller.copyNodeLink(store, nodeId).then((copied) => {
          if (copied) toast.success(t('today.linkCopied', 'Link copied'));
        });
      },
    },
    {
      id: 'copy',
      icon: <Copy size={16} />,
      label: t('common.copy', 'Copy'),
      onClick: () => {
        if (controller.copySelection() === 0) toast.success(t('common.copied', 'Copied'));
        close(false);
      },
    },
    ...(controller.selectionHasImages()
      ? [
          {
            id: 'copy-without-images',
            icon: <ImageOff size={16} />,
            label: t('today.copy.withoutImages', 'Copy without images'),
            onClick: () => {
              controller.copySelection({ images: false });
              close(false);
            },
          },
        ]
      : []),
    ...(!isZoomRoot
      ? [
          {
            id: 'delete',
            icon: <Trash2 size={16} />,
            label: t('common.delete', 'Delete'),
            destructive: true,
            onClick: () => {
              controller.deleteSelection();
              close(true);
            },
          },
        ]
      : []),
  ];

  return (
    <MobileSessionMenuSheet
      open
      onOpenChange={(open) => {
        if (!open && !actionClosed.current) props.onClose(false);
      }}
      title={t('today.nodeMenu', 'Node actions')}
      infoRows={[]}
      actions={actions}
    />
  );
}

export function TodayMobileSessionMentionSheet(props: {
  sessionId: SessionId | null;
  workspaceId: string | null;
  actions: TodayMentionStatusActions;
  canManage: boolean;
  /** Its parent places it: no Later, and Move to Focus only out of Done. */
  followsParent?: boolean;
  onOpenSession: (sessionId: SessionId) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [laterOpen, setLaterOpen] = useState(false);
  const maxHeight = useFoldAwareSheetHeight(75, false);
  const sessionId = props.sessionId;
  const display = useTodaySessionDisplay((sessionId ?? '') as SessionId);
  const open = sessionId !== null && display.state === 'ok';

  const runAction = (result: Promise<void> | void) => {
    void Promise.resolve(result).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error));
    });
  };

  if (!sessionId) return null;
  const title =
    display.state === 'ok'
      ? display.title || t('today.untitledSession', 'Untitled session')
      : t('today.untitledSession', 'Untitled session');

  return (
    <>
      <Drawer
        open={open && !laterOpen}
        onOpenChange={(next) => {
          if (!next && !laterOpen) props.onClose();
        }}
      >
        <DrawerContent
          style={{ maxHeight }}
          xstyle={styles.sheetContent}
          data-testid="today-mobile-session-sheet"
        >
          <DrawerTitle visuallyHidden>{title}</DrawerTitle>
          <DrawerDescription visuallyHidden>{title}</DrawerDescription>
          {display.state === 'ok' ? (
            <div {...stylex.props(styles.sheetBody)} style={{ paddingTop: 8, gap: 16 }}>
              <div {...stylex.props(styles.mentionHead)}>
                <div {...stylex.props(styles.mentionStatusLine)}>
                  <TodayStatusGlyph status={display.status} />
                  <span>
                    {display.snoozeCountdown
                      ? t('today.laterWithCountdown', '{{label}} · {{countdown}}', {
                          label: t('sessions.contextMenu.snooze', 'Later'),
                          countdown: display.snoozeCountdown,
                        })
                      : todayStatusLabel(t, display.status)}
                  </span>
                </div>
                <div {...stylex.props(styles.mentionTitle)}>{title}</div>
              </div>

              <div {...stylex.props(styles.statusGrid)}>
                {!display.canToggleUnread ? null : display.unread ? (
                  <button
                    type="button"
                    {...stylex.props(styles.statusChipBtn)}
                    onClick={() => {
                      runAction(props.actions.markRead(sessionId, display.lastMessageAt));
                      props.onClose();
                    }}
                  >
                    <MailOpen size={20} strokeWidth={1.75} />
                    <span>{t('today.markRead', 'Mark as read')}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    {...stylex.props(styles.statusChipBtn)}
                    onClick={() => {
                      runAction(props.actions.markUnread(sessionId));
                      props.onClose();
                    }}
                  >
                    <Mail size={20} strokeWidth={1.75} />
                    <span>{t('sessions.contextMenu.markUnread', 'Mark as unread')}</span>
                  </button>
                )}

                {props.canManage && !props.followsParent ? (
                  <button
                    type="button"
                    {...stylex.props(styles.statusChipBtn)}
                    onClick={() => setLaterOpen(true)}
                  >
                    <AlarmClock size={20} strokeWidth={1.75} />
                    <span>{t('sessions.contextMenu.snooze', 'Later')}</span>
                  </button>
                ) : null}

                {props.canManage && display.group !== 'settled' ? (
                  <button
                    type="button"
                    {...stylex.props(styles.statusChipBtn)}
                    onClick={() => {
                      runAction(props.actions.settle(sessionId));
                      props.onClose();
                    }}
                  >
                    <CheckCircle2 size={20} strokeWidth={1.75} />
                    <span>{t('today.markDone', 'Done')}</span>
                  </button>
                ) : null}

                {props.canManage &&
                (props.followsParent ? display.group === 'settled' : display.group !== 'focus') ? (
                  <button
                    type="button"
                    {...stylex.props(styles.statusChipBtn)}
                    onClick={() => {
                      runAction(props.actions.moveToFocus(sessionId));
                      props.onClose();
                    }}
                  >
                    <ArrowUpCircle size={20} strokeWidth={1.75} />
                    <span>{t('sessions.contextMenu.moveToFocus', 'Move to Focus')}</span>
                  </button>
                ) : null}
              </div>

              <div {...stylex.props(styles.mentionPrimaryActions)}>
                <button
                  type="button"
                  {...stylex.props(styles.primaryOpenBtn)}
                  data-testid="today-mobile-session-open"
                  onClick={() => {
                    props.onClose();
                    props.onOpenSession(sessionId);
                  }}
                >
                  <ExternalLink size={18} strokeWidth={2} />
                  <span>{t('today.mobile.openSession', 'Open conversation')}</span>
                </button>
                {props.workspaceId ? (
                  <button
                    type="button"
                    {...stylex.props(styles.secondaryCopyBtn)}
                    onClick={() => {
                      void writeTextToClipboard(
                        buildSessionLink({ sessionId, workspaceId: props.workspaceId! })
                      ).then((copied) => {
                        if (copied) toast.success(t('today.linkCopied', 'Link copied'));
                      });
                      props.onClose();
                    }}
                  >
                    <Copy size={18} strokeWidth={1.75} />
                    <span>{t('today.copyLink', 'Copy link')}</span>
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </DrawerContent>
      </Drawer>

      <MobileLaterSheet
        open={laterOpen}
        onOpenChange={(next) => {
          setLaterOpen(next);
          if (!next) props.onClose();
        }}
        title={title}
        nowMs={getServerNow()}
        onPick={(until) => {
          runAction(props.actions.snooze(sessionId, until));
          setLaterOpen(false);
          props.onClose();
        }}
      />
    </>
  );
}

export function TodayMobileAncestorSheet(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  crumbs: readonly TodayCrumb[];
}) {
  const { t } = useTranslation();
  const maxHeight = useFoldAwareSheetHeight(70, false);
  return (
    <Drawer open={props.open} onOpenChange={props.onOpenChange}>
      <DrawerContent style={{ maxHeight }} xstyle={styles.sheetContent}>
        <DrawerTitle xstyle={styles.sheetTitle}>{t('today.breadcrumb', 'Location')}</DrawerTitle>
        <DrawerDescription visuallyHidden>{t('today.breadcrumb', 'Location')}</DrawerDescription>
        <div {...stylex.props(styles.sheetBody)}>
          <div {...stylex.props(styles.ancestorList)}>
            {props.crumbs.map((crumb, index) => (
              <button
                key={crumb.key}
                type="button"
                {...stylex.props(styles.ancestorRow)}
                style={{ paddingInlineStart: 12 + Math.min(index, 4) * 14 }}
                disabled={!crumb.onSelect}
                onClick={() => {
                  props.onOpenChange(false);
                  crumb.onSelect?.();
                }}
              >
                {crumb.onSelect ? (
                  <ChevronRight size={14} style={{ opacity: 0.5, flexShrink: 0 }} />
                ) : (
                  <Check size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                )}
                <span {...stylex.props(styles.titleText)}>{crumb.label}</span>
              </button>
            ))}
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

function buildMonthCells(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const offset = (first.getDay() + 6) % 7;
  return Array.from(
    { length: 42 },
    (_, index) => new Date(first.getFullYear(), first.getMonth(), 1 - offset + index)
  );
}

const noopSubscribe = () => () => {};
const noSnapshot = () => null;
