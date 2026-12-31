import { duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import * as stylex from '@stylexjs/stylex';
import {
  CalendarArrowUp,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Code2,
  ImageOff,
  ImagePlus,
  Copy,
  Link2,
  Maximize2,
  MessageSquarePlus,
  MoreHorizontal,
  PictureInPicture2,
  Pin,
  Square,
  SquareCheck,
  Table2,
  Trash2,
  Type,
} from 'lucide-react';
import { formatKeyBinding, isMac } from '@/lib/commands';
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { todayFullWidthAtom } from '@/atoms/sidebar-state';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  GLOBAL_SHORTCUT_DEFAULTS,
  TODAY_MENTION_CHAR,
  buildTodayLink,
  getSessionRoomId,
  getTodayDocId,
  parseTodayDate,
  readTodayText,
  type SessionId,
  type TodayDate,
  type TodayRichText,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Kbd } from '@lody/ui/kbd';
import { Menu } from '@lody/ui/menu';
import { Popover } from '@lody/ui/popover';
import { Toggle } from '@lody/ui/toggle';
import { Tooltip } from '@lody/ui/tooltip';
import { userAtom } from '@/atoms';
import { navigationSidebarVisibleAtom, showNavigationSidebarAtom } from '@/atoms/layout-state';
import {
  useMacWindowControls,
  useMacWindowControlsOverPage,
} from '@/hooks/use-mac-window-controls';
import { isElectronRenderer } from '@/lib/electron';
import { openTodayWindow } from '@/lib/desktop-window';
import { currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { isNativeAppShell } from '@/lib/native-platform';
import { withClassName } from '@/lib/stylex';
import {
  WINDOW_DRAG_EXEMPT_CLASS,
  useMacTrafficLightRowPadStyle,
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';
import { RailHeaderContext, useRailPageHeader } from '../workspace-frame';
import { SidebarHistoryControls } from '../sidebar-history-controls';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { authTokenAtom, runtimeAtom } from '@/atoms/runtime';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { useGlobalShortcuts } from '@/hooks/use-global-shortcuts';
import { useIsMobile } from '@/hooks/use-mobile';
import { useMobileBackHandler } from '@/hooks/use-mobile-back-handler';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import { useStatusViewWritable } from '@/hooks/use-status-view-writable';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { MobileEdgeBackSwipeZone } from '@/components/mobile/mobile-edge-back-swipe';
import { UserAvatar } from '../user-avatar';
import { writeTextToClipboard } from '@/lib/clipboard';
import { toast } from '@/lib/toast';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { openSessionDeepLink } from '@/lib/session-deep-link';
import {
  hasAcceptableSessionMentionTransfer,
  isSessionMentionDragFrom,
  readSessionMentionDragSessionId,
  registerSessionMentionPointerTarget,
} from '@/lib/session-mention-drag';
import { useTodayEditor } from './editor/today-editor-context';
import { TodayUploadGuard } from './today-upload-guard';
import { TodayEditorContext } from './editor/today-editor-context';
import { TodayEditorController, todayImageFiles } from './editor/today-editor-controller';
import { pickTodayImageFiles, type TodayImageEnvironment } from './today-image-assets';
import { reportTodayCopy } from './today-copy-toast';
import { todayCopyImages, todayCopyNodes } from './editor/today-clipboard-html';

/** A drag that carries files whose type is an image (names are unknown until drop). */
const hasDraggedImageFiles = (data: DataTransfer | null) =>
  !!data &&
  Array.from(data.items ?? []).some(
    (item) => item.kind === 'file' && item.type.startsWith('image/')
  );
import { TodayLiveSessionPicker } from './today-mention-picker';
import { TodayMembersContext } from './today-members';
import { TodayDaySection } from './today-day-section';
import {
  TodayMobileContext,
  TodayMoreAtEndContext,
  todayOutline,
  todaySurfaceMarker,
} from './outline.stylex';
import { TodaySelectionBar } from './today-selection-bar';
import { TodayMentionStatusMenuHost } from './today-mention-status-menu';

type LoadedTodayConvertDialog = typeof import('./today-convert-dialog').TodayConvertDialog;
let todayConvertDialogLoading: Promise<LoadedTodayConvertDialog> | undefined;
let todayConvertDialogLoaded: LoadedTodayConvertDialog | undefined;

function loadTodayConvertDialog(): Promise<LoadedTodayConvertDialog> {
  if (todayConvertDialogLoaded) return Promise.resolve(todayConvertDialogLoaded);
  return (todayConvertDialogLoading ??= import('./today-convert-dialog').then(
    (module) => {
      todayConvertDialogLoaded = module.TodayConvertDialog;
      return module.TodayConvertDialog;
    },
    (error: unknown) => {
      todayConvertDialogLoading = undefined;
      throw error;
    }
  ));
}
import {
  TodayMobileAncestorSheet,
  TodayMobileBatchBar,
  TodayMobileCalendarSheet,
  TodayMobileHeader,
  TodayMobileKeyboardBar,
  TodayMobileMoreSheet,
  TodayMobileNodeMenuSheet,
  useMobileVisualViewportInset,
} from './today-mobile-chrome';
import { buildConvertPrompt, todayMentionMarkdown } from './editor/block-selection';
import type { TodayPageStore } from '@/lib/today/today-page-store';
import { TodayAssetError, type TodayImageRef, type TodayNodeId } from '@lody/shared';
import { buildDayStream, localTodayDate, todayDateToLocalDate } from './today-stream';
import { TodayBreadcrumb, type TodayCrumb } from './today-breadcrumb';
import { useTodayClock } from './use-today-clock';
import { markTodayWindowBoot } from '@/lib/today/today-window-boot-timeline';

/**
 * What a Today surface shows: a member's stream around `date`, or with
 * `focus` only that day (`'day'`) or one node of it (its id).
 */
export type TodayViewTarget = {
  member?: string;
  date?: string;
  focus?: import('@lody/shared').TodayFocus;
};

/** Opens a conversation a mention points at; the host decides where it shows. */
export type TodayOpenSession = (target: { sessionId: SessionId; workspaceId: string }) => void;

/** Default max width of the Today page's text column, in px. */
export const TODAY_READABLE_WIDTH = 720;

const styles = stylex.create({
  tooltipWithShortcut: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
  },
  root: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
  },
  toolbar: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
    paddingInline: space[4],
  },
  /* Page or pinned column, the toolbar is the window-top row: the session tab
     bar's 44px, so its controls line up with every other page's header. */
  windowRowToolbar: { boxSizing: 'border-box', height: '2.75rem' },
  // Clears the macOS traffic lights while the navigation sidebar is hidden.
  toolbarBesideTrafficLights: { paddingLeft: '96px' },
  // The card's rim puts the row 1px below the 4px frame step the macOS row
  // padding assumes; without this the controls centre at y=24, a pixel under
  // the traffic lights and the sidebar header's controls at y=23.
  toolbarOnTrafficLightLine: { marginTop: -1 },
  controls: { display: 'flex', alignItems: 'center', gap: space[1] },
  pinnedToolbar: { paddingInlineEnd: space[2], columnGap: space[1] },
  pinnedControls: { marginInlineStart: 'auto' },
  pinnedTitle: { flex: 'none', paddingInline: space[4], paddingBlock: space[1] },
  pinIcon: {
    transform: 'rotate(0deg)',
    transitionProperty: {
      default: 'transform',
      '@media (prefers-reduced-motion: reduce)': 'none',
    },
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  pinUnpinned: {
    transform: 'rotate(45deg)',
  },
  title: {
    flex: 1,
    minWidth: 0,
    fontSize: text.subheadlineSize,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  scroller: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    // The fold toggles hang left of the text: keep a full gutter beside them too.
    paddingInlineStart: `calc(${space[6]} + ${todayOutline.foldOverhang})`,
    paddingInlineEnd: space[6],
    paddingBottom: space[8],
    boxShadow: { ':focus-visible': 'none' },
  },
  // The pinned column is narrow: a tighter end gutter.
  scrollerPinned: { paddingInlineEnd: space[4] },
  // Pinned with the sidebar hidden, the column is the window's leftmost
  // surface and lines up with the macOS close button (x 16–30): the bullet
  // dots centre on its right edge (x=30), which puts the fold toggles' centre
  // on its left edge (x=16). The text column starts at the dot's left edge
  // (30 - 3); the card's content edge starts 5px in (4px of window ground plus
  // the rim, as laid out).
  scrollerAtWindowEdge: {
    paddingInlineStart: 'calc(30px - 3px - 5px)',
  },
  scrollerMobile: {
    paddingInlineStart: todayOutline.mobilePage,
    paddingInlineEnd: todayOutline.mobilePage,
    paddingBottom: 'calc(80px + var(--safe-area-bottom, 0px))',
    overflowX: 'hidden',
  },
  mobileEdgeZoneHost: {
    position: 'relative',
    flex: 1,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
  },
  // The readable column (Obsidian 700px, Notion ~708px, AFFiNE ~752px of
  // text): centred, shrinking with the window inside the scroller's gutters.
  // The scroller stays full width, so its scrollbar, drops and clicks beside
  // the column keep working.
  column: { maxWidth: TODAY_READABLE_WIDTH, marginInline: 'auto' },
  back: {
    position: 'absolute',
    insetInline: 0,
    bottom: space[4],
    display: 'flex',
    justifyContent: 'center',
    pointerEvents: 'none',
  },
  backButton: { pointerEvents: 'auto' },
  calendar: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[2],
    width: 252,
  },
  calendarHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    fontSize: text.subheadlineSize,
  },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 2 },
  weekday: { fontSize: text.captionSize, color: colors.tertiaryLabel, textAlign: 'center' },
  day: {
    position: 'relative',
    height: 30,
    borderRadius: radius.small,
    borderWidth: 0,
    background: 'none',
    color: colors.label,
    fontSize: text.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    ':hover': { backgroundColor: colors.hoverFill },
  },
  dayOutside: { color: colors.tertiaryLabel },
  dayToday: { color: colors.accent, fontWeight: 600 },
  dayMark: {
    position: 'absolute',
    bottom: 3,
    left: '50%',
    width: 4,
    height: 4,
    marginLeft: -2,
    borderRadius: radius.full,
    backgroundColor: colors.secondaryLabel,
  },
});

/**
 * The Today day stream for one member. Behavior: specs/today-outline.md.
 * Navigation is the host's: the full page writes the route search, the pinned
 * column keeps its own state.
 */
export function TodayView(props: {
  target: TodayViewTarget;
  onNavigate: (target: TodayViewTarget) => void;
  /**
   * Rendered as the pinned column (vs the full page). In the standalone window
   * it is instead whether the window stays above all others.
   */
  pinned?: boolean;
  onTogglePin?: () => void;
  /** Rendered as the desktop's standalone Today window. */
  standalone?: boolean;
  ownerWindow?: Window;
  onDayReady?: () => void;
  onOpenSession?: TodayOpenSession;
  onMobileBack?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const viewportIsMobile = useIsMobile();
  const scope = useResolvedWorkspaceScope({ docMetaRequired: false });
  const activeRuntime = useAtomValue(runtimeAtom);
  const runtime =
    scope.enabled && activeRuntime && scope.workspaceId === activeRuntime.workspaceId
      ? activeRuntime
      : null;
  const todayWritable = useStatusViewWritable();
  const self = useAtomValue(userAtom)?.id ?? null;
  const userId = props.target.member ?? self;
  const today = useTodayClock(undefined, props.ownerWindow);
  const sidebarVisible = useAtomValue(navigationSidebarVisibleAtom);
  const rail = useContext(RailHeaderContext);
  const anchor = props.target.date ? (parseTodayDate(props.target.date) ?? undefined) : undefined;
  const [registered, setRegistered] = useState<readonly TodayDate[]>([]);
  const [fullWidth, setFullWidth] = useAtom(todayFullWidthAtom);
  const [empty, setEmpty] = useState<ReadonlySet<TodayDate>>(new Set());
  const [moreOpen, setMoreOpen] = useState(false);
  const [mobileCalendarOpen, setMobileCalendarOpen] = useState(false);
  const [mobileAncestorOpen, setMobileAncestorOpen] = useState(false);
  const { members, isMultiMember } = useWorkspaceMembers();
  const membersById = useMemo(
    () => new Map(members.map((member) => [member.userId, member] as const)),
    [members]
  );
  const latest = useRef({
    membersById,
    target: props.target,
    onNavigate: props.onNavigate,
    self,
    todayWritable,
  });
  latest.current = {
    membersById,
    target: props.target,
    onNavigate: props.onNavigate,
    self,
    todayWritable,
  };
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const standalone = props.standalone ?? false;
  const pinnedColumn = !standalone && (props.pinned ?? false);
  const isMobile = viewportIsMobile && !standalone && !pinnedColumn;
  const openSession = useRef<TodayOpenSession>(openSessionDeepLink);
  openSession.current = props.onOpenSession ?? openSessionDeepLink;

  useEffect(() => {
    setRegistered([]);
    setEmpty(new Set());
    if (!runtime || !userId) return undefined;
    markTodayWindowBoot('view-runtime');
    return runtime.todayPages.observeDates(userId, setRegistered);
  }, [runtime, userId]);

  const onEmptyChange = useCallback((date: TodayDate, isEmpty: boolean) => {
    setEmpty((previous) => {
      if (previous.has(date) === isEmpty) return previous;
      const next = new Set(previous);
      if (isEmpty) next.add(date);
      else next.delete(date);
      return next;
    });
  }, []);
  const focus = props.target.focus;
  const focusDate = focus ? (anchor ?? today) : null;
  const zoomRoot = focus && focus !== 'day' ? (focus as TodayNodeId) : null;
  const days = useMemo(
    () => (focusDate ? [focusDate] : buildDayStream({ today, anchor, registered, empty })),
    [anchor, empty, focusDate, registered, today]
  );
  const cache = runtime?.todayPages ?? null;
  const jotai = useStore();
  const [controller, setController] = useState<TodayEditorController | null>(null);
  useEffect(() => {
    if (controller) controller.today = today;
  }, [controller, today]);
  useEffect(() => {
    if (!cache) return undefined;
    const created = new TodayEditorController(cache);
    created.readOnly = !latest.current.todayWritable;
    const workspaceId = runtime?.workspaceId ?? null;
    created.workspaceId = workspaceId;
    created.workspaceSlug = runtime?.workspaceSlug ?? workspaceSlug ?? null;
    // Local-only workspaces have no Web address: their links stay `lody://`.
    created.webLinks = runtime?.cloudStreamsEnabled !== false;
    created.imageEnv = workspaceId
      ? {
          workspaceId,
          storage: runtime?.cloudStreamsEnabled === false ? 'local' : 'cloud',
          encrypted: runtime?.contentMode === 'e2ee',
          get localMachineId() {
            return jotai.get(localMachineIdAtom);
          },
          token: () => jotai.get(authTokenAtom),
          ...(runtime?.attachmentToken ? { attachmentToken: runtime.attachmentToken } : {}),
        }
      : null;
    created.onImageError = (error) => {
      const reason = error instanceof TodayAssetError ? error.reason : 'unavailable';
      toast.error(
        reason === 'too-large'
          ? t('today.image.tooLarge', 'Images must be 10 MB or smaller')
          : reason === 'unsupported-type'
            ? t('today.image.unsupported', 'Only PNG, JPEG, WebP and GIF images can be added')
            : t('today.image.uploadFailed', 'Could not add the image')
      );
    };
    created.mentionTitle = (mention) =>
      mention.kind === 'session'
        ? (jotai.get(sessionMetaAtomFamily(getSessionRoomId(mention.id as SessionId)))?.title ?? '')
        : mention.kind === 'member'
          ? (latest.current.membersById.get(mention.id)?.name ?? '')
          : (mention.label ?? '');
    created.mentionText = (mention) =>
      todayMentionMarkdown(mention, {
        workspaceId,
        title:
          mention.kind === 'session'
            ? jotai.get(sessionMetaAtomFamily(getSessionRoomId(mention.id as SessionId)))?.title
            : mention.kind === 'member'
              ? latest.current.membersById.get(mention.id)?.name
              : null,
      });
    created.onOpenMember = (memberId) => {
      const { target, onNavigate, self: me } = latest.current;
      onNavigate({ date: target.date, member: memberId === me ? undefined : memberId });
    };
    created.onOpenSession = (sessionId) => {
      if (workspaceId) openSession.current({ sessionId: sessionId as SessionId, workspaceId });
    };
    setController(created);
    return () => {
      created.dispose();
      setController(null);
    };
  }, [cache, jotai]);
  useEffect(() => {
    if (controller) controller.workspaceSlug = runtime?.workspaceSlug ?? workspaceSlug ?? null;
  }, [controller, runtime?.workspaceSlug, workspaceSlug]);
  useEffect(() => {
    if (controller) controller.mobile = isMobile;
  }, [controller, isMobile]);
  useEffect(() => {
    if (controller) controller.readOnly = !todayWritable;
  }, [controller, todayWritable]);
  // A focused node that moved to another day: open it where it lives now (§2 redirects).
  useEffect(() => {
    if (!controller || !runtime || !userId || !zoomRoot || !focusDate) return undefined;
    let live = true;
    const link = { workspaceId: runtime.workspaceId, userId, date: focusDate, focus: zoomRoot };
    void controller.resolveTodayLink(link).then((resolved) => {
      if (!live || !resolved?.moved) return;
      const { target, onNavigate, self: me } = latest.current;
      toast.info(t('today.movedHint', 'This note moved to {{date}}', { date: resolved.link.date }));
      onNavigate({
        ...target,
        member: resolved.link.userId === me ? undefined : resolved.link.userId,
        date: resolved.link.date === today ? undefined : resolved.link.date,
        focus: resolved.link.focus,
      });
    });
    return () => {
      live = false;
    };
  }, [controller, runtime, userId, zoomRoot, focusDate, today, t]);
  useEffect(() => {
    if (!controller) return;
    controller.onMovedLink = (link) =>
      toast.info(t('today.movedHint', 'This note moved to {{date}}', { date: link.date }));
  }, [controller, t]);
  useEffect(() => {
    if (!controller) return;
    controller.copyLabels = {
      image: (alt) =>
        t('today.copy.image', 'Image: {{alt}}', {
          alt: alt?.trim() || t('today.copy.imageFallback', 'Image'),
        }),
      open: t('today.copy.open', '(Open in Lody)'),
    };
    controller.onCopyStatus = (status) => reportTodayCopy(status, t, controller);
  }, [controller, t]);
  const viewingMember =
    userId && userId !== self ? (members.find((member) => member.userId === userId) ?? null) : null;
  const memberName = viewingMember?.name;
  useEffect(
    () => controller?.setFocus(focusDate ? { date: focusDate, rootId: zoomRoot } : null),
    [controller, focusDate, zoomRoot]
  );

  const streamReturn = useRef<{ target: TodayViewTarget; anchor: TodayScrollAnchor | null } | null>(
    null
  );
  const dateParam = (date: TodayDate) => (date === today ? undefined : date);
  const enterFocus = (next: TodayViewTarget) => {
    if (!props.target.focus) {
      streamReturn.current = {
        target: props.target,
        anchor: captureScrollAnchor(controller?.getSurface() ?? null),
      };
    }
    props.onNavigate(next);
  };
  const leaveFocus = () =>
    props.onNavigate(streamReturn.current?.target ?? { member: props.target.member });
  const focusPage = () =>
    focusDate && userId ? cache?.peek(getTodayDocId(userId, focusDate)) : undefined;
  const nav = {
    zoom: (store: TodayPageStore, nodeId: TodayNodeId) =>
      enterFocus({ member: props.target.member, date: dateParam(store.date), focus: nodeId }),
    zoomOut: () => {
      if (!focusDate) return;
      if (!zoomRoot) return leaveFocus();
      const parent = focusPage()?.outline.getNode(zoomRoot)?.parentId;
      props.onNavigate({ ...props.target, focus: parent ?? 'day' });
    },
    openDay: (date: TodayDate) =>
      enterFocus({ member: props.target.member, date: dateParam(date), focus: 'day' }),
  };
  const navRef = useRef(nav);
  navRef.current = nav;
  useEffect(() => {
    if (!controller) return undefined;
    controller.onZoom = (store, nodeId) => navRef.current.zoom(store, nodeId);
    controller.onZoomOut = () => navRef.current.zoomOut();
    return () => {
      controller.onZoom = null;
      controller.onZoomOut = null;
    };
  }, [controller]);
  useLayoutEffect(() => {
    if (focusDate || !streamReturn.current) return undefined;
    const { anchor } = streamReturn.current;
    streamReturn.current = null;
    return restoreScrollAnchor(controller?.getSurface() ?? null, anchor);
  }, [controller, focusDate]);

  const handleMobileBack = useCallback(() => {
    if (controller?.getBlockSelection()) {
      controller.clearBlockSelection();
      return;
    }
    if (controller?.getActive()) {
      controller.deactivate();
      return;
    }
    if (focusDate) {
      navRef.current.zoomOut();
      return;
    }
    props.onMobileBack?.();
  }, [controller, focusDate, props.onMobileBack]);

  useMobileBackHandler(handleMobileBack, { enabled: isMobile, layer: 'page' });

  if (!runtime || !userId) return null;
  const toolbarSurface: TodayToolbarSurface = standalone
    ? 'standalone'
    : pinnedColumn
      ? 'pinned'
      : 'page';
  // Keep Toggle aria-label static to match aria-pressed; the tooltip states the next action.
  const pinControlLabel = standalone
    ? t('today.pinWindow', 'Keep on top')
    : t('today.pin', 'Pin to sidebar');
  const pinTooltip = standalone
    ? props.pinned
      ? t('today.unpinWindow', 'Stop keeping on top')
      : pinControlLabel
    : props.pinned
      ? t('today.unpin', 'Unpin')
      : pinControlLabel;
  const moreLabel = t('today.more', 'More');
  const rootLabel = memberName
    ? t('today.memberTitle', '{{name}}’s Today', { name: memberName })
    : t('today.nav', 'Today');
  const mobileBackLabel = (() => {
    if (!focusDate) return t('common.back', 'Back');
    if (!zoomRoot) return rootLabel;
    const parentId = focusPage()?.outline.getNode(zoomRoot)?.parentId ?? null;
    if (!parentId) return focusDate;
    const parentText = focusPage()
      ?.outline.getNode(parentId)
      ?.text.replaceAll(TODAY_MENTION_CHAR, '')
      .trim();
    return parentText || t('today.untitledNode', 'Untitled');
  })();
  const copyCurrentLink = () => {
    void writeTextToClipboard(buildTodayLink(runtime.workspaceId, userId, anchor ?? today)).then(
      (copied) => {
        if (copied) toast.success(t('today.linkCopied', 'Link copied'));
      }
    );
  };
  return (
    <TodayMobileContext.Provider value={isMobile}>
      <TodayEditorContext.Provider value={controller}>
        <TodayMembersContext.Provider value={membersById}>
          <div {...stylex.props(styles.root)} data-testid="today-view">
            {isMobile ? (
              <TodayMobileHeader
                title={focusDate ? (zoomRoot ? t('today.nav', 'Today') : focusDate) : rootLabel}
                backLabel={mobileBackLabel}
                isFocus={!!focusDate}
                onBack={handleMobileBack}
                onLongPressBack={focusDate ? () => setMobileAncestorOpen(true) : undefined}
                onOpenCalendar={() => setMobileCalendarOpen(true)}
                onOpenMore={() => setMoreOpen(true)}
                viewingMember={viewingMember}
                onReturnToMyToday={
                  viewingMember
                    ? () => props.onNavigate({ date: props.target.date, member: undefined })
                    : undefined
                }
              />
            ) : (
              <TodayToolbar
                surface={toolbarSurface}
                title={
                  focusDate ? (
                    <TodayFocusCrumbs
                      page={focusPage}
                      date={focusDate}
                      zoomRoot={zoomRoot}
                      rootLabel={rootLabel}
                      onStream={leaveFocus}
                      onFocus={(next) => props.onNavigate({ ...props.target, focus: next })}
                    />
                  ) : memberName ? (
                    t('today.memberTitle', '{{name}}’s Today', { name: memberName })
                  ) : null
                }
                interactiveTitle={!!focusDate}
              >
                <Tooltip.Provider delay={400}>
                  <TodayCalendar
                    today={today}
                    selected={anchor ?? today}
                    registered={registered}
                    language={i18n.language}
                    onPick={(date) =>
                      props.onNavigate({ ...props.target, date: date === today ? undefined : date })
                    }
                  />
                  {!standalone && workspaceSlug && isElectronRenderer() ? (
                    <TodayOpenWindowButton
                      workspaceSlug={workspaceSlug}
                      member={props.target.member}
                      date={props.target.date}
                    />
                  ) : null}
                  {props.onTogglePin ? (
                    <Tooltip.Root>
                      <Tooltip.Trigger
                        render={
                          <Toggle
                            size="small"
                            icon
                            pressed={props.pinned ?? false}
                            aria-label={pinControlLabel}
                            onPressedChange={() => props.onTogglePin?.()}
                          >
                            <Pin
                              size={16}
                              strokeWidth={1.5}
                              fill="none"
                              {...stylex.props(styles.pinIcon, !props.pinned && styles.pinUnpinned)}
                            />
                          </Toggle>
                        }
                      />
                      <Tooltip.Content side="bottom">{pinTooltip}</Tooltip.Content>
                    </Tooltip.Root>
                  ) : null}
                  <Menu.Root open={moreOpen} onOpenChange={setMoreOpen}>
                    <Tooltip.Root disabled={moreOpen}>
                      <Tooltip.Trigger
                        render={
                          <Menu.Trigger
                            render={
                              <Button variant="ghost" size="small" icon aria-label={moreLabel}>
                                <MoreHorizontal size={16} strokeWidth={1.5} />
                              </Button>
                            }
                          />
                        }
                      />
                      <Tooltip.Content side="bottom">{moreLabel}</Tooltip.Content>
                    </Tooltip.Root>
                    <Menu.Content>
                      {isMultiMember ? (
                        <Menu.Submenu>
                          <Menu.SubmenuTrigger>
                            {t('today.viewMember', "View a member's Today")}
                          </Menu.SubmenuTrigger>
                          <Menu.Content>
                            {members.map((member) => (
                              <Menu.Item
                                key={member.userId}
                                icon={
                                  <UserAvatar user={{ id: member.userId, ...member }} size="mini" />
                                }
                                onClick={() =>
                                  props.onNavigate({
                                    date: props.target.date,
                                    member: member.userId === self ? undefined : member.userId,
                                  })
                                }
                              >
                                {member.name}
                              </Menu.Item>
                            ))}
                          </Menu.Content>
                        </Menu.Submenu>
                      ) : null}
                      {pinnedColumn || standalone ? null : (
                        <Menu.CheckboxItem
                          checked={fullWidth}
                          indicatorSide="end"
                          onCheckedChange={(checked) => setFullWidth(checked)}
                        >
                          {t('today.fullWidth', 'Full width')}
                        </Menu.CheckboxItem>
                      )}
                      <Menu.Item onClick={copyCurrentLink}>
                        {t('today.copyLink', 'Copy link')}
                      </Menu.Item>
                    </Menu.Content>
                  </Menu.Root>
                </Tooltip.Provider>
              </TodayToolbar>
            )}
            <div
              {...stylex.props(isMobile && styles.mobileEdgeZoneHost)}
              style={!isMobile ? { display: 'contents' } : undefined}
            >
              {isMobile && focusDate ? (
                <MobileEdgeBackSwipeZone
                  isNativeApp={isNativeAppShell()}
                  onBack={() => navRef.current.zoomOut()}
                  zIndex={60}
                />
              ) : null}
              <TodayOutlineSurface
                controller={controller}
                fullWidth={isMobile || pinnedColumn || standalone || fullWidth}
                placement={
                  isMobile
                    ? 'mobile'
                    : standalone
                      ? 'pinned'
                      : pinnedColumn
                        ? sidebarVisible && !rail?.todayFirst
                          ? 'pinned'
                          : 'pinnedAtWindowEdge'
                        : 'page'
                }
              >
                {isMobile && focusDate ? (
                  <TodayFocusCrumbs
                    page={focusPage}
                    date={focusDate}
                    zoomRoot={zoomRoot}
                    rootLabel={rootLabel}
                    onStream={leaveFocus}
                    onFocus={(next) => props.onNavigate({ ...props.target, focus: next })}
                    onOpenEllipsis={() => setMobileAncestorOpen(true)}
                  />
                ) : null}
                {days.map((date, index) => (
                  <TodayDaySection
                    key={`${userId}:${date}`}
                    cache={runtime.todayPages}
                    userId={userId}
                    date={date}
                    today={today}
                    isTop={index === 0}
                    onPageReady={index === 0 ? props.onDayReady : undefined}
                    onEmptyChange={onEmptyChange}
                    zoomRoot={zoomRoot}
                    onOpenDay={focusDate ? undefined : nav.openDay}
                  />
                ))}
              </TodayOutlineSurface>
            </div>
            <TodayLiveSessionPicker />
            <TodayNodeActions pinned={pinnedColumn} />
            <TodayUploadGuard />
            <TodayMentionStatusMenuHost />
            {isMobile ? (
              <>
                <TodayMobileCalendarSheet
                  open={mobileCalendarOpen}
                  onOpenChange={setMobileCalendarOpen}
                  today={today}
                  selected={anchor ?? today}
                  registered={registered}
                  language={i18n.language}
                  onPick={(date) =>
                    props.onNavigate({ ...props.target, date: date === today ? undefined : date })
                  }
                />
                <TodayMobileMoreSheet
                  open={moreOpen}
                  onOpenChange={setMoreOpen}
                  members={members}
                  isMultiMember={isMultiMember}
                  currentMemberId={userId}
                  onSelectMember={(memberId) =>
                    props.onNavigate({
                      date: props.target.date,
                      member: memberId === self ? undefined : memberId,
                    })
                  }
                  onCopyLink={copyCurrentLink}
                />
                {focusDate ? (
                  <TodayMobileAncestorSheetHost
                    open={mobileAncestorOpen}
                    onOpenChange={setMobileAncestorOpen}
                    page={focusPage}
                    date={focusDate}
                    zoomRoot={zoomRoot}
                    rootLabel={rootLabel}
                    onStream={leaveFocus}
                    onFocus={(next) => props.onNavigate({ ...props.target, focus: next })}
                  />
                ) : null}
              </>
            ) : null}
            {anchor && anchor !== today && !focusDate ? (
              <div {...stylex.props(styles.back)}>
                <span {...stylex.props(styles.backButton)}>
                  <Button
                    variant="secondary"
                    size="small"
                    shape="pill"
                    onClick={() => props.onNavigate({ ...props.target, date: undefined })}
                  >
                    {t('today.backToToday', 'Back to today')}
                  </Button>
                </span>
              </div>
            ) : null}
          </div>
        </TodayMembersContext.Provider>
      </TodayEditorContext.Provider>
    </TodayMobileContext.Provider>
  );
}

export type TodayToolbarSurface = 'page' | 'pinned' | 'standalone';

/**
 * The Today toolbar. Every surface is a window-top row under a drag strip, so
 * the row drags (and on macOS double-click zooms) the window and its controls
 * are drag-exempt; when the sidebar is hidden the main window's leftmost Today
 * surface carries sidebar navigation. Only rows that can reach the window's
 * right edge pad for the Windows caption buttons, never the pinned column.
 */
export function TodayToolbar(props: {
  surface?: TodayToolbarSurface;
  title: ReactNode;
  /** The title holds controls (the focus view's breadcrumb): they must take clicks. */
  interactiveTitle?: boolean;
  children: ReactNode;
}) {
  const sidebarVisible = useAtomValue(navigationSidebarVisibleAtom);
  const showSidebar = useSetAtom(showNavigationSidebarAtom);
  const macWindowControls = useMacWindowControls();
  const macWindowControlsOverPage = useMacWindowControlsOverPage();
  const dragStyle = useWindowDragRegionStyle();
  const captionPadStyle = useWindowsCaptionPadStyle();
  const captionRowPadStyle = useWindowsCaptionRowPadStyle();
  const trafficLightRowPadStyle = useMacTrafficLightRowPadStyle({
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });
  const { t } = useTranslation();
  const railHeader = useRailPageHeader();
  const surface = props.surface ?? 'page';
  const standalone = surface === 'standalone';
  const leading = surface === 'pinned' && railHeader?.todayFirst;
  const exemptClassName = dragStyle ? WINDOW_DRAG_EXEMPT_CLASS : undefined;
  const besideTrafficLights = standalone
    ? macWindowControls
    : !sidebarVisible && macWindowControlsOverPage;
  const title =
    leading && !props.title ? null : (
      <span
        {...withClassName(
          stylex.props(styles.title, railHeader?.title, leading && styles.pinnedTitle),
          props.interactiveTitle ? exemptClassName : undefined
        )}
      >
        {props.title ?? (railHeader ? t('today.nav') : null)}
      </span>
    );
  return (
    <>
      <div
        {...stylex.props(
          styles.toolbar,
          styles.windowRowToolbar,
          besideTrafficLights && styles.toolbarBesideTrafficLights,
          trafficLightRowPadStyle !== undefined && styles.toolbarOnTrafficLightLine,
          dragStyle,
          surface === 'pinned' ? undefined : captionPadStyle,
          captionRowPadStyle,
          trafficLightRowPadStyle,
          !standalone && railHeader?.header,
          leading && styles.pinnedToolbar
        )}
        data-testid="today-toolbar"
      >
        {/* Reserve the shared navigation controls whenever Today leads the frame. */}
        {(leading || !sidebarVisible) && !standalone ? (
          <SidebarHistoryControls onToggleSidebar={showSidebar} className={exemptClassName} />
        ) : null}
        {!leading && title}
        <div
          {...withClassName(
            stylex.props(styles.controls, leading && styles.pinnedControls),
            exemptClassName
          )}
        >
          {props.children}
        </div>
      </div>
      {leading && title}
    </>
  );
}

/**
 * A node's menu, from its "⋯" button or a right-click on its bullet: the
 * selection bar's actions for that one node, plus zooming into it.
 */
function TodayNodeMenu(props: {
  store: TodayPageStore;
  nodeId: TodayNodeId;
  anchor: HTMLElement | { x: number; y: number };
  controller: TodayEditorController;
  onConvert: () => void;
  onClose: (keepSelection: boolean) => void;
}) {
  const { t } = useTranslation();
  const { store, nodeId, controller, anchor } = props;
  const madeTable = useRef(false);
  const node = store.outline.getNode(nodeId);
  const positioned = useMemo(
    () =>
      'getBoundingClientRect' in anchor
        ? anchor
        : {
            getBoundingClientRect: () => new DOMRect(anchor.x, anchor.y, 0, 0),
          },
    [anchor]
  );
  if (!node) return null;
  const canConvert = node.text.replaceAll(TODAY_MENTION_CHAR, '').trim().length > 0;
  const current = node.block?.kind ?? (node.todo ? 'todo' : 'text');
  const isMacPlatform = isMac();
  return (
    <Menu.Root open onOpenChange={(open) => !open && props.onClose(false)}>
      <Menu.Content
        anchor={positioned}
        side="bottom"
        align="start"
        // A table just made edits its first cell: closing must not take focus back.
        finalFocus={() => !madeTable.current}
      >
        <Menu.Item
          icon={<Maximize2 size={16} />}
          shortcut={isMacPlatform ? '⌥→' : 'Alt+→'}
          onClick={() => {
            props.onClose(false);
            controller.onZoom?.(store, nodeId);
          }}
        >
          {t('today.zoomIn', 'Zoom in')}
        </Menu.Item>
        {node.todo === 'todo' && !controller.readOnly ? (
          <Menu.Item
            icon={<SquareCheck size={16} />}
            shortcut={formatKeyBinding('Mod+Enter')}
            onClick={() => {
              controller.cycleNodeTodo(store, nodeId);
              props.onClose(false);
            }}
          >
            {t('today.todo.markDone', 'Mark as done')}
          </Menu.Item>
        ) : null}
        {/* A group, not a submenu: Base UI closes an anchored root menu as a "sibling" when its submenu opens. */}
        <Menu.Separator />
        <Menu.Group>
          <Menu.GroupLabel>{t('today.turnInto', 'Turn into')}</Menu.GroupLabel>
          {(
            [
              ['text', <Type size={16} />, t('today.turnInto.text', 'Text')],
              ['todo', <Square size={16} />, t('today.turnInto.todo', 'To-do')],
              ['code', <Code2 size={16} />, t('today.turnInto.code', 'Code block')],
              ['table', <Table2 size={16} />, t('today.turnInto.table', 'Table')],
            ] as const
          ).map(([kind, icon, label]) => (
            <Menu.Item
              key={kind}
              icon={icon}
              disabled={kind === current}
              onClick={() => {
                madeTable.current = kind === 'table';
                props.onClose(false);
                controller.turnInto(store, nodeId, kind);
              }}
            >
              {label}
            </Menu.Item>
          ))}
        </Menu.Group>
        <Menu.Separator />
        {controller.imageEnv && !node.block ? (
          node.image ? (
            <Menu.Item
              icon={<ImageOff size={16} />}
              onClick={() => {
                controller.removeNodeImage(store, nodeId);
                props.onClose(false);
              }}
            >
              {t('today.image.remove', 'Remove image')}
            </Menu.Item>
          ) : (
            <Menu.Item
              icon={<ImagePlus size={16} />}
              onClick={() => {
                props.onClose(false);
                void pickTodayImageFiles().then((files) =>
                  controller.insertImages(store, nodeId, files)
                );
              }}
            >
              {t('today.image.add', 'Add image…')}
            </Menu.Item>
          )
        ) : null}
        <Menu.Item
          icon={<MessageSquarePlus size={16} />}
          disabled={!canConvert}
          onClick={() => {
            props.onClose(true);
            props.onConvert();
          }}
        >
          {t('today.convertToTask', 'Convert to task')}
        </Menu.Item>
        {controller.canMoveToToday(store) && controller.zoomRoot(store) !== nodeId ? (
          <Menu.Item
            icon={<CalendarArrowUp size={16} />}
            onClick={() => {
              props.onClose(false);
              // After the menu's own close clears the selection, so the moved nodes stay selected.
              queueMicrotask(() => void controller.moveToToday(store, [nodeId]));
            }}
          >
            {t('today.moveToToday', 'Move to today')}
          </Menu.Item>
        ) : null}
        <Menu.Separator />
        <Menu.Item
          icon={<Link2 size={16} />}
          onClick={() => {
            props.onClose(false);
            void controller.copyNodeLink(store, nodeId).then((copied) => {
              if (copied) toast.success(t('today.linkCopied', 'Link copied'));
            });
          }}
        >
          {t('today.copyLink', 'Copy link')}
        </Menu.Item>
        <Menu.Item
          icon={<Copy size={16} />}
          shortcut={formatKeyBinding('Mod+C')}
          onClick={() => {
            controller.copySelection();
            props.onClose(false);
          }}
        >
          {t('common.copy', 'Copy')}
        </Menu.Item>
        {controller.selectionHasImages() ? (
          <Menu.Item
            icon={<ImageOff size={16} />}
            onClick={() => {
              controller.copySelection({ images: false });
              props.onClose(false);
            }}
          >
            {t('today.copy.withoutImages', 'Copy without images')}
          </Menu.Item>
        ) : null}
        <Menu.Item
          icon={<Trash2 size={16} />}
          tone="destructive"
          onClick={() => {
            controller.deleteSelection();
            props.onClose(true);
          }}
        >
          {t('common.delete', 'Delete')}
        </Menu.Item>
      </Menu.Content>
    </Menu.Root>
  );
}

/** Where the stream was: the top visible row and its offset (plus the raw scroll, as a fallback). */
export type TodayScrollAnchor = { nodeId: string | null; offset: number; scrollTop: number };

export function captureScrollAnchor(surface: HTMLElement | null): TodayScrollAnchor | null {
  if (!surface) return null;
  const top = surface.getBoundingClientRect().top;
  for (const row of surface.querySelectorAll<HTMLElement>('[data-today-node]')) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > top) {
      return {
        nodeId: row.dataset.todayNode ?? null,
        offset: rect.top - top,
        scrollTop: surface.scrollTop,
      };
    }
  }
  return { nodeId: null, offset: 0, scrollTop: surface.scrollTop };
}

/**
 * Put the stream back where it was. Days above may have grown or shrunk
 * meanwhile, so after the raw offset the anchor row is lined up again once it
 * mounts (the stream's pages open over a few frames).
 */
export function restoreScrollAnchor(surface: HTMLElement | null, anchor: TodayScrollAnchor | null) {
  if (!surface || !anchor) return undefined;
  surface.scrollTop = anchor.scrollTop;
  let frames = 0;
  let handle = 0;
  const align = () => {
    const row = anchor.nodeId
      ? surface.querySelector<HTMLElement>(`[data-today-node="${CSS.escape(anchor.nodeId)}"]`)
      : null;
    if (row) {
      surface.scrollTop +=
        row.getBoundingClientRect().top - surface.getBoundingClientRect().top - anchor.offset;
      return;
    }
    frames += 1;
    if (frames < 30) handle = requestAnimationFrame(align);
  };
  align();
  return () => cancelAnimationFrame(handle);
}

/** The focus view's breadcrumb: back to the stream, the day, and the zoomed node's ancestors. */
export function TodayFocusCrumbs(props: {
  /** The focused day's page, once a section has opened it. */
  page: () => TodayPageStore | undefined;
  date: TodayDate;
  zoomRoot: TodayNodeId | null;
  rootLabel: string;
  onStream: () => void;
  onFocus: (focus: import('@lody/shared').TodayFocus) => void;
  onOpenEllipsis?: () => void;
}) {
  const crumbs = useTodayFocusCrumbs(props);
  return <TodayBreadcrumb crumbs={crumbs} onOpenEllipsis={props.onOpenEllipsis} />;
}

function TodayMobileAncestorSheetHost(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  page: () => TodayPageStore | undefined;
  date: TodayDate;
  zoomRoot: TodayNodeId | null;
  rootLabel: string;
  onStream: () => void;
  onFocus: (focus: import('@lody/shared').TodayFocus) => void;
}) {
  const crumbs = useTodayFocusCrumbs(props);
  return (
    <TodayMobileAncestorSheet open={props.open} onOpenChange={props.onOpenChange} crumbs={crumbs} />
  );
}

function useTodayFocusCrumbs(props: {
  page: () => TodayPageStore | undefined;
  date: TodayDate;
  zoomRoot: TodayNodeId | null;
  rootLabel: string;
  onStream: () => void;
  onFocus: (focus: import('@lody/shared').TodayFocus) => void;
}): TodayCrumb[] {
  const { t } = useTranslation();
  const { zoomRoot } = props;
  useTodayEditor();
  const page = props.page();
  useSyncExternalStore(page?.subscribe ?? noopSubscribe, page?.getSnapshot ?? noSnapshot);
  const label = (nodeId: TodayNodeId) => {
    const text = page?.outline.getNode(nodeId)?.text.replaceAll(TODAY_MENTION_CHAR, '').trim();
    return text || t('today.untitledNode', 'Untitled');
  };
  const ancestors: TodayNodeId[] = [];
  for (
    let parent = zoomRoot ? (page?.outline.getNode(zoomRoot)?.parentId ?? null) : null;
    parent;
    parent = page?.outline.getNode(parent)?.parentId ?? null
  ) {
    ancestors.unshift(parent);
  }
  return [
    { key: 'stream', label: props.rootLabel, onSelect: props.onStream },
    {
      key: 'day',
      label: props.date,
      onSelect: zoomRoot ? () => props.onFocus('day') : undefined,
    },
    ...ancestors.map((id) => ({ key: id, label: label(id), onSelect: () => props.onFocus(id) })),
    ...(zoomRoot ? [{ key: zoomRoot, label: label(zoomRoot) }] : []),
  ];
}

const noopSubscribe = () => () => {};
const noSnapshot = () => null;

/** The scroll surface: focus, keys and clipboard for block selection. */
export function TodayOutlineSurface(props: {
  controller: TodayEditorController | null;
  /** Span the whole width instead of the readable column (the pinned column is narrow anyway). */
  fullWidth?: boolean;
  /** Where the surface sits: its gutters follow (default `page`). */
  placement?: 'page' | 'pinned' | 'pinnedAtWindowEdge' | 'mobile';
  children: React.ReactNode;
}) {
  const { controller } = props;
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const mobile = props.placement === 'mobile';
  const vvInset = useMobileVisualViewportInset();
  useEffect(() => {
    const element = surfaceRef.current;
    if (!element || !controller) return undefined;
    // Pinned sidebar rows drag by pointer, not HTML5: they report here.
    return registerSessionMentionPointerTarget(element, {
      accepts: () => true,
      hover: (x, y) => controller.hoverExternal(x, y),
      leave: () => controller.leaveExternal(),
      drop: (sessionId, point) => {
        if (point) controller.dropExternal(sessionId, point.x, point.y);
      },
    });
  }, [controller]);
  return (
    <div
      {...stylex.props(
        todaySurfaceMarker,
        styles.scroller,
        props.placement !== undefined &&
          props.placement !== 'page' &&
          props.placement !== 'mobile' &&
          styles.scrollerPinned,
        props.placement === 'pinnedAtWindowEdge' && styles.scrollerAtWindowEdge,
        mobile && styles.scrollerMobile
      )}
      style={
        mobile
          ? {
              paddingBottom:
                vvInset > 0
                  ? `calc(var(--native-keyboard-height, 0px) + ${vvInset}px + 84px)`
                  : 'calc(var(--native-keyboard-height, 0px) + var(--safe-area-bottom, 0px) + 84px)',
            }
          : undefined
      }
      ref={(element) => {
        surfaceRef.current = element;
        controller?.attachSurface(element);
      }}
      onDragOverCapture={(event) => {
        if (controller?.imageEnv && hasDraggedImageFiles(event.dataTransfer)) {
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = 'copy';
          return;
        }
        if (!controller || !hasAcceptableSessionMentionTransfer(event.dataTransfer)) return;
        // Captured so the node editor never inserts the dragged title as text.
        event.preventDefault();
        event.stopPropagation();
        // A mention dragged out of Today is meant for a conversation, never a drop here.
        if (isSessionMentionDragFrom(event.dataTransfer, 'today')) {
          event.dataTransfer.dropEffect = 'none';
          controller.leaveExternal();
          return;
        }
        event.dataTransfer.dropEffect = 'copy';
        controller.hoverExternal(event.clientX, event.clientY);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          controller?.leaveExternal();
        }
      }}
      onDropCapture={(event) => {
        const images = controller?.imageEnv ? todayImageFiles(event.dataTransfer) : [];
        if (controller && images.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          controller.dropImages(images, event.clientX, event.clientY);
          return;
        }
        if (!controller || !hasAcceptableSessionMentionTransfer(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        const sessionId = isSessionMentionDragFrom(event.dataTransfer, 'today')
          ? null
          : readSessionMentionDragSessionId(event.dataTransfer);
        if (sessionId) controller.dropExternal(sessionId, event.clientX, event.clientY);
        else controller.leaveExternal();
      }}
      tabIndex={-1}
      role="tree"
      data-today-scroller=""
      aria-multiselectable
      onKeyDown={(event) => {
        if (event.target === event.currentTarget) controller?.onBlockKey(event.nativeEvent);
      }}
      onCopy={(event) => controller?.onBlockClipboard(event.nativeEvent, false)}
      onCut={(event) => controller?.onBlockClipboard(event.nativeEvent, true)}
      onPaste={(event) => {
        if (event.target === event.currentTarget) controller?.onBlockPaste(event.nativeEvent);
      }}
    >
      <TodayMoreAtEndContext.Provider value={props.placement === 'pinnedAtWindowEdge'}>
        <div {...stylex.props(!props.fullWidth && styles.column)}>{props.children}</div>
      </TodayMoreAtEndContext.Provider>
      <TodayDragLayer />
    </div>
  );
}

const dragStyles = stylex.create({
  line: {
    position: 'fixed',
    height: 2,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    pointerEvents: 'none',
    zIndex: 40,
  },
  lineDot: {
    position: 'absolute',
    left: -4,
    top: -3,
    width: 8,
    height: 8,
    borderRadius: radius.full,
    borderWidth: 2,
    borderStyle: 'solid',
    borderColor: colors.accent,
    backgroundColor: colors.background,
  },
  blocked: {
    position: 'fixed',
    padding: `${space[1]} ${space[2]}`,
    borderRadius: radius.small,
    backgroundColor: colors.raisedBackground,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    boxShadow: '0 4px 12px rgb(0 0 0 / 0.12)',
    pointerEvents: 'none',
    zIndex: 41,
  },
  ghost: {
    position: 'fixed',
    maxWidth: 280,
    padding: `${space[1]} ${space[2]}`,
    borderRadius: radius.small,
    backgroundColor: colors.raisedBackground,
    color: colors.label,
    fontSize: text.subheadlineSize,
    boxShadow: '0 8px 24px rgb(0 0 0 / 0.18)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    pointerEvents: 'none',
    zIndex: 42,
  },
  // Released: glide to the landing line (or back home) and fade.
  ghostSettling: {
    opacity: 0,
    transitionProperty: {
      default: 'top, left, opacity',
      '@media (prefers-reduced-motion: reduce)': 'none',
    },
    transitionDuration: duration.fast,
    transitionTimingFunction: 'ease-out',
  },
});

/** The drop line, the "can't move here" note, and the dragged card. */
function TodayDragLayer() {
  const { t } = useTranslation();
  const controller = useTodayEditor();
  const indicator = controller?.getDropIndicator() ?? null;
  const ghost = controller?.getDragGhost() ?? null;
  const viewWidth = controller?.getSurface()?.ownerDocument.defaultView?.innerWidth ?? 0;
  const touchWidth = viewWidth > 0 ? Math.min(280, viewWidth - 24) : 280;
  const touchLeft = (x: number) =>
    Math.max(12, Math.min(x - 100, viewWidth > 0 ? viewWidth - 12 - touchWidth : x - 100));
  return (
    <>
      {indicator?.kind === 'line' ? (
        <div
          {...stylex.props(dragStyles.line)}
          style={{ top: indicator.top - 1, left: indicator.left, width: indicator.width }}
        >
          <span {...stylex.props(dragStyles.lineDot)} />
        </div>
      ) : null}
      {indicator?.kind === 'blocked' ? (
        <div
          {...stylex.props(dragStyles.blocked)}
          style={{ top: indicator.y + 16, left: indicator.x + 12 }}
        >
          {t('today.cannotDropHere', "Can't drop here")}
        </div>
      ) : null}
      {ghost ? (
        <div
          {...stylex.props(dragStyles.ghost, ghost.settling && dragStyles.ghostSettling)}
          style={
            ghost.touch
              ? {
                  top: Math.max(8, ghost.y - 44),
                  left: touchLeft(ghost.x),
                  maxWidth: touchWidth,
                }
              : { top: ghost.y + 8, left: ghost.x + 12 }
          }
        >
          {ghost.count > 1
            ? t('today.movingNodes', 'Moving {{count}} nodes', { count: ghost.count })
            : ghost.label || '\u00a0'}
          {ghost.touch && (ghost.descendantCount ?? 0) > 0 ? (
            <span
              style={{
                marginInlineStart: 6,
                padding: '1px 5px',
                borderRadius: 999,
                fontSize: text.captionSize,
                fontWeight: 600,
                backgroundColor: 'var(--accent)',
                color: 'var(--accent-foreground)',
              }}
            >
              +{ghost.descendantCount}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export type TodayConvertDialogComponent = ComponentType<{
  open: boolean;
  prompt: string;
  promptWithAncestors?: string | null;
  onAccepted: (sessionId: SessionId) => void;
  onOpenChange: (open: boolean) => void;
  onPresented?: () => void;
  images?: readonly TodayImageRef[];
  imageEnv?: TodayImageEnvironment | null;
}>;

/**
 * The selection bar and "Convert to task". Only an accepted conversation changes
 * the node: unchanged since the dialog opened, the line becomes the mention
 * (children stay, folded); edited meanwhile, the mention is prefixed; a node
 * deleted meanwhile gets a mention node appended to the page instead. The dialog is replaceable so Storybook
 * can stand in for the full new-conversation surface.
 */
export function TodayNodeActions(props: {
  pinned: boolean;
  ConvertDialog?: TodayConvertDialogComponent;
}) {
  const { t } = useTranslation();
  const controller = useTodayEditor();
  const mobile = useContext(TodayMobileContext);
  const CustomConvertDialog = props.ConvertDialog;
  const [converting, setConverting] = useState<{
    store: TodayPageStore;
    nodeId: TodayNodeId;
    prompt: string;
    promptWithAncestors: string | null;
    /** The images the prompt links to, in document order. */
    images: TodayImageRef[];
    /** The node's text when the dialog opened: unchanged, the line becomes the mention. */
    snapshot: TodayRichText;
  } | null>(null);
  const [nodeMenu, setNodeMenu] = useState<{
    store: TodayPageStore;
    nodeId: TodayNodeId;
    anchor: HTMLElement | { x: number; y: number };
  } | null>(null);
  useEffect(() => {
    if (!controller) return undefined;
    controller.onNodeMenu = (store, nodeId, anchor) => {
      controller.selectBlocks(store, [nodeId]);
      setNodeMenu({ store, nodeId, anchor });
    };
    return () => {
      controller.onNodeMenu = null;
    };
  }, [controller]);
  const [LoadedConvertDialog, setLoadedConvertDialog] = useState<LoadedTodayConvertDialog | null>(
    () => todayConvertDialogLoaded ?? null
  );
  useEffect(() => {
    if (CustomConvertDialog || converting === null || LoadedConvertDialog) return undefined;
    let cancelled = false;
    void loadTodayConvertDialog().then(
      (component) => {
        if (!cancelled) setLoadedConvertDialog(() => component);
      },
      (error: unknown) => {
        if (cancelled) return;
        setConverting(null);
        controller?.clearBlockSelection();
        toast.error(error instanceof Error ? error.message : t('common.error', 'Error'));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [CustomConvertDialog, LoadedConvertDialog, controller, converting, t]);
  const convert = (store: TodayPageStore, nodeId: TodayNodeId) => {
    const [fragment] = store.outline.extract([nodeId]);
    const text = store.outline.getText(nodeId);
    if (!fragment || !text || !controller) return;
    // A task built now would miss an image still on its way in: wait for it.
    const subtree = new Set<TodayNodeId | null>();
    const walk = (id: TodayNodeId) => {
      subtree.add(id);
      for (const child of store.outline.childIds(id)) walk(child);
    };
    walk(nodeId);
    if (controller.uploads.hasPendingAt(store, subtree)) {
      toast.info(
        t('today.convertUploading', 'Images are still uploading. Convert once they are added.')
      );
      return;
    }
    const ancestors: TodayRichText[] = [];
    for (
      let parent = store.outline.getNode(nodeId)?.parentId ?? null;
      parent;
      parent = store.outline.getNode(parent)?.parentId ?? null
    ) {
      const node = store.outline.getNode(parent);
      if (!node) break;
      ancestors.unshift({ text: node.text, mentions: [...node.mentions] });
    }
    // Images go as links to their nodes; the agent fetches them (getImage).
    const found = todayCopyImages(todayCopyNodes(store.outline, [nodeId], [fragment]));
    const links = new Map<string, string | null>();
    for (const { node, image } of found) {
      if (links.has(image.assetId)) continue;
      links.set(image.assetId, node.id ? (controller.nodeLink(store, node.id)?.url ?? null) : null);
    }
    const imageLink = (image: TodayImageRef) => links.get(image.assetId) ?? null;
    setConverting({
      store,
      nodeId,
      prompt: buildConvertPrompt(fragment, controller.mentionText, [], imageLink),
      promptWithAncestors:
        ancestors.length > 0
          ? buildConvertPrompt(fragment, controller.mentionText, ancestors, imageLink)
          : null,
      images: found.map(({ image }) => image),
      snapshot: readTodayText(text),
    });
  };
  const convertDialogProps = {
    open: converting !== null,
    prompt: converting?.prompt ?? '',
    promptWithAncestors: converting?.promptWithAncestors ?? null,
    images: converting?.images ?? [],
    imageEnv: controller?.imageEnv ?? null,
    onPresented: () => controller?.deactivate(),
    onOpenChange: (open: boolean) => {
      if (!open) {
        setConverting(null);
        controller?.clearBlockSelection();
      }
    },
    onAccepted: (sessionId: SessionId) => {
      const target = converting;
      if (!target) return;
      const { store, nodeId, snapshot } = target;
      const mention = { kind: 'session', id: sessionId };
      // A read-only page keeps its node; the new conversation still opens below.
      const writable = !controller?.readOnly;
      const converted =
        writable &&
        store.undo.structural(() => store.outline.convertToMention(nodeId, mention, snapshot));
      if (writable && !converted) {
        store.undo.structural(() =>
          store.outline.insertMentionNode(
            { parentId: null, index: Number.MAX_SAFE_INTEGER },
            mention
          )
        );
      }
      if (props.pinned) controller?.onOpenSession?.(sessionId);
      else if (mobile) {
        toast.success(t('today.mobile.converted', 'Converted to task'), {
          action: {
            label: t('today.mobile.openMention', 'Open'),
            onClick: () => controller?.onOpenSession?.(sessionId),
          },
        });
      }
    },
  };
  return (
    <>
      {mobile ? (
        <>
          <TodayMobileKeyboardBar
            onConvert={convert}
            onOpenNodeMenu={(store, nodeId, anchor) => {
              controller?.selectBlocks(store, [nodeId]);
              setNodeMenu({ store, nodeId, anchor });
            }}
            onOpenMentionSheet={(sessionId) => {
              const anchor = controller?.getEditorRoot();
              if (anchor) controller?.onMentionMenu?.(sessionId, anchor);
            }}
          />
          {converting || nodeMenu ? null : <TodayMobileBatchBar onConvert={convert} />}
        </>
      ) : converting || nodeMenu ? null : (
        <TodaySelectionBar onConvert={convert} />
      )}
      {nodeMenu && controller ? (
        mobile ? (
          <TodayMobileNodeMenuSheet
            store={nodeMenu.store}
            nodeId={nodeMenu.nodeId}
            controller={controller}
            onConvert={() => convert(nodeMenu.store, nodeMenu.nodeId)}
            onClose={(keepSelection) => {
              setNodeMenu(null);
              if (!keepSelection) controller.clearBlockSelection();
            }}
          />
        ) : (
          <TodayNodeMenu
            {...nodeMenu}
            controller={controller}
            onConvert={() => convert(nodeMenu.store, nodeMenu.nodeId)}
            onClose={(keepSelection) => {
              setNodeMenu(null);
              if (!keepSelection) controller.clearBlockSelection();
            }}
          />
        )
      ) : null}
      {CustomConvertDialog ? (
        <CustomConvertDialog {...convertDialogProps} />
      ) : converting !== null && LoadedConvertDialog ? (
        <LoadedConvertDialog {...convertDialogProps} />
      ) : null}
    </>
  );
}

function TodayOpenWindowButton(props: { workspaceSlug: string; member?: string; date?: string }) {
  const { t } = useTranslation();
  const { shortcuts: globalShortcuts } = useGlobalShortcuts();
  const toggleWindowEntry = globalShortcuts.find((entry) => entry.id === 'today.toggleWindow');
  const toggleWindowBinding = toggleWindowEntry
    ? toggleWindowEntry.binding
    : GLOBAL_SHORTCUT_DEFAULTS['today.toggleWindow'];
  const openWindowLabel = t('today.openWindow', 'Open in new window');
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <Button
            variant="ghost"
            size="small"
            icon
            aria-label={openWindowLabel}
            onClick={() =>
              openTodayWindow({
                workspace: props.workspaceSlug,
                member: props.member,
                date: props.date,
              })
            }
          >
            <PictureInPicture2 size={16} strokeWidth={1.5} />
          </Button>
        }
      />
      <Tooltip.Content side="bottom">
        {toggleWindowBinding ? (
          <span {...stylex.props(styles.tooltipWithShortcut)}>
            {openWindowLabel}
            <Kbd>{formatKeyBinding(toggleWindowBinding)}</Kbd>
          </span>
        ) : (
          openWindowLabel
        )}
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

const calendarFormattersCache = new Map<
  string,
  { weekday: Intl.DateTimeFormat; month: Intl.DateTimeFormat }
>();

function getCalendarFormatters(locale: string) {
  let cached = calendarFormattersCache.get(locale);
  if (!cached) {
    cached = {
      weekday: new Intl.DateTimeFormat(locale, { weekday: 'narrow' }),
      month: new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }),
    };
    calendarFormattersCache.set(locale, cached);
  }
  return cached;
}

function TodayCalendar(props: {
  today: TodayDate;
  selected: TodayDate;
  registered: readonly TodayDate[];
  language: string;
  onPick: (date: TodayDate) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => todayDateToLocalDate(props.selected));
  const marked = useMemo(() => new Set(props.registered), [props.registered]);
  const cells = useMemo(() => monthCells(month), [month]);
  const { weekday: weekdayFormat, month: monthFormat } = getCalendarFormatters(
    toIntlLocaleOrEn(props.language)
  );
  const calendarLabel = t('today.calendar', 'Pick a date');
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setMonth(todayDateToLocalDate(props.selected));
      }}
    >
      <Tooltip.Root disabled={open}>
        <Tooltip.Trigger
          render={
            <Popover.Trigger
              render={
                <Button variant="ghost" size="small" icon aria-label={calendarLabel}>
                  <CalendarDays size={16} strokeWidth={1.5} />
                </Button>
              }
            />
          }
        />
        <Tooltip.Content side="bottom">{calendarLabel}</Tooltip.Content>
      </Tooltip.Root>
      <Popover.Content>
        <div {...stylex.props(styles.calendar)}>
          <div {...stylex.props(styles.calendarHead)}>
            <Button
              variant="ghost"
              size="mini"
              icon
              aria-label={t('today.previousMonth', 'Previous month')}
              onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
            >
              <ChevronLeft size={14} />
            </Button>
            <span>{monthFormat.format(month)}</span>
            <Button
              variant="ghost"
              size="mini"
              icon
              aria-label={t('today.nextMonth', 'Next month')}
              onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
            >
              <ChevronRight size={14} />
            </Button>
          </div>
          <div {...stylex.props(styles.grid)}>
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
                    styles.day,
                    cell.getMonth() !== month.getMonth() && styles.dayOutside,
                    date === props.today && styles.dayToday
                  )}
                  aria-pressed={date === props.selected}
                  onClick={() => {
                    setOpen(false);
                    props.onPick(date);
                  }}
                >
                  {cell.getDate()}
                  {marked.has(date) ? <span {...stylex.props(styles.dayMark)} /> : null}
                </button>
              );
            })}
          </div>
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}

/** Six Monday-first weeks covering `month`. */
function monthCells(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const offset = (first.getDay() + 6) % 7;
  return Array.from(
    { length: 42 },
    (_, index) => new Date(first.getFullYear(), first.getMonth(), 1 - offset + index)
  );
}
