import { Kbd } from '@lody/ui/kbd';
import { PluginSidebar } from '../plugins/shell-surfaces';
import { duration, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { avatar as avatarTokens } from '@lody/ui/avatar/avatar.tokens.stylex';
import { EncryptedWorkspaceMark } from '@/components/e2ee/encrypted-workspace-mark';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { useLatestRef } from '@/hooks/use-latest-ref';
import { useTranslation } from 'react-i18next';
import { isElectronRenderer, isMacOSElectronRenderer } from '@/lib/electron';
import { ContextMenu } from '@lody/ui/context-menu';
import { isNewWindowClick, openDesktopWindow } from '@/lib/desktop-window';
import { PinSectionNameDialog, type SidebarPinSectionMenu } from './pin-section-menu';
import { pinSectionKey } from './pinned-rows-dnd';
import {
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  forwardRef,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { showNavigationSidebarAtom } from '@/atoms/layout-state';
import { RailHeaderContext } from './workspace-frame';
import { cn } from '@lody/views/lib/cn';
import {
  BOOT_SHELL_SIDEBAR_WIDTH,
  getNavigationSidebarDefaultWidth,
  isMobileSidebarDevice,
} from '@/lib/boot-shell-script';
import { sidebarScrollTopByWorkspaceAtom } from '@/atoms/sidebar-state';
import type { CustomizableSidebarNavItem } from '@/atoms/settings';
import {
  RAIL_HEADER_STYLE,
  WINDOW_DRAG_EXEMPT_CLASS,
  WINDOW_DRAG_HEADER_STYLE,
  useMacTrafficLightRowPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';
import { useElectronFullscreen } from '@/lib/electron';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import * as stylex from '@stylexjs/stylex';
import { sidebarSurface } from './sidebar-surface';
import { themeColors } from '../style/theme-colors.stylex';
import {
  themeFontWeight,
  themeRadius,
  themeSpace,
  themeDuration,
  themeEasing,
  themeShadow,
} from '../style/theme-scale.stylex';
import { SidebarBindingPill } from '@/components/sidebar-shortcut-pill';
import { sidebarShortcutOverlayActiveAtom } from '@/atoms/sidebar-shortcuts';
import { Tooltip } from '@lody/ui/tooltip';
import { WorkingGrid } from '@/ui/working-grid';
import { commands, formatKeyBinding, type ShortcutCommandId } from '@/lib/commands';
import { setCommandPaletteOpen } from '@/lib/commands/palette-state';
import { Menu } from '@/ui/menu';
import { ScrollArea } from '@lody/ui/scroll-area';
import { BotSidebarAvatar } from '@/components/bot/lody-bot-icon';
import { LodyBotIcon } from '@/components/bot/bot-icon-svg';
import type { NavigationSection } from '@/atoms/navigation-section';
import {
  NAVIGATION_RAIL_WIDTH,
  NavigationRail,
  NavigationRailButton,
  navigationRailButtonStyles,
  type NavigationRailItem,
} from './navigation-rail';
import {
  AppWindow,
  Archive,
  CircleHelp,
  CirclePlus,
  FolderPlus,
  Cpu,
  UserPlus,
  SquarePen,
  BookOpen,
  Droplet,
  Bug,
  CalendarDays,
  ClipboardList,
  EyeOff,
  ListTodo,
  Github,
  GitPullRequest,
  Link2,
  ListX,
  ListFilter,
  MessageSquareMore,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Users,
} from 'lucide-react';
import { MynauiEditOne } from '@lody/ui';
import {
  HistoryButtons,
  SidebarHistoryControls,
  useNavigationAvailability,
} from './sidebar-history-controls';
import {
  SessionList,
  type SessionListProps,
  type SessionListPullRequestOpen,
  type SessionListRow,
} from './session-list';
import {
  SidebarUpdatedSessionList,
  type SidebarStatusTiers,
  type SidebarUpdatedBucketKey,
  type SidebarUpdatedItem,
  type SidebarUpdatedSessionListLabels,
} from './sidebar-updated-session-list';
import {
  SidebarPinnedSections,
  type SidebarPinSectionActions,
  type SidebarPinnedSection,
} from './sidebar-pinned-sections';
import { SidebarFilterMenu, type SidebarFilterLabels } from './sidebar-filter-menu';
import type { ArchiveSettled, MarkSectionRead } from './sidebar-section-menu';
import { WorkspaceAvatar } from './workspace-avatar';
import { AuthRecoveryEntrySlot } from './auth-recovery-entry';
import type { SidebarOrganizeMode } from '@/atoms/sidebar-state';
import { useIsMobile } from '@/hooks/use-mobile';
import { useSessionDragAutoScroll } from '@/hooks/use-session-drag-auto-scroll';
import { useStableNow } from '@/hooks/use-stable-now';
import { loadArchiveView, loadPrOverviewView, loadTodayPage } from '@/lib/workspace-route-code';
import {
  SIDEBAR_ROW_TEXT_CLASS,
  SIDEBAR_CAPTION_TEXT_CLASS,
  SIDEBAR_HELPER_TEXT_CLASS,
  SIDEBAR_CONTROL_TEXT_CLASS,
} from './sidebar-row-shared';

/**
 * The parts of the sidebar shell that were Tailwind. The rows' own box, ink
 * and fills come from `sidebarSurface`; these are the pieces around it.
 */
const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

/** Keyboard focus scrolls a row clear of the pinned section and subsection headers. */
const STICKY_SECTION_HEADER_CLEARANCE = '60px';

const shellStyles = stylex.create({
  recovery: {
    marginTop: 'calc(var(--spacing) * 3)',
    borderRadius: 'calc(infinity * 1px)',
    borderColor: 'hsl(var(--sidebar-border) / 1)',
    paddingInline: 'calc(var(--spacing) * 3)',
    boxShadow: { default: 'none', ':focus-visible': 'none', ':active': 'none' },
    backgroundColor: {
      default: 'hsl(var(--sidebar-background) / 1)',
      ':hover': {
        default: 'hsl(var(--sidebar-background) / 1)',
        '@media (hover: hover)': 'hsl(var(--sidebar-hover) / 1)',
      },
    },
    color: {
      default: 'hsl(var(--sidebar-foreground) / 1)',
      ':hover': {
        default: 'hsl(var(--sidebar-foreground) / 1)',
        '@media (hover: hover)': 'hsl(var(--sidebar-hover-foreground) / 1)',
      },
    },
  },
  switcherGap: { gap: 'calc(var(--spacing) * 1.5)' },
  headerTooltipRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1.5)',
  },
  railToolbar: {
    display: 'flex',
    alignItems: 'center',
    boxSizing: 'border-box',
    gap: themeSpace[0.5],
    paddingInline: space[2],
    justifyContent: 'space-between',
    pointerEvents: 'none',
  },
  toolbarAction: { pointerEvents: 'auto' },

  workspaceMenu: { width: 292 },
  railAvatar: { fontSize: text.captionSize, [avatarTokens.sizeMedium]: themeSpace[7] },
  railWorkspaceActiveRing: {
    boxShadow: {
      default: 'inset 0 0 0 1.5px hsl(var(--primary) / 0.85)',
      ':focus-visible': 'inset 0 0 0 2px hsl(var(--sidebar-ring))',
    },
  },
  railStatusDot: {
    position: 'absolute',
    right: 2,
    bottom: 2,
    width: 7,
    height: 7,
    borderRadius: radius.full,
    boxShadow: '0 0 0 1.5px hsl(var(--sidebar-background))',
  },
  railStatusDotOffline: { backgroundColor: themeColors.statusDanger },
  railStatusDotSyncing: { backgroundColor: themeColors.statusWarning },
  switcherAvatar: { fontSize: '9px', [avatarTokens.sizeMedium]: 'calc(var(--spacing) * 4)' },
  switcherMenuAvatar: { fontSize: '10px', [avatarTokens.sizeMedium]: 'calc(var(--spacing) * 5)' },
  switcherMenu: { width: 'calc(var(--spacing) * 64)' },
  switcherMenuHeading: { fontWeight: 'var(--font-weight-medium)' },
  switcherMenuChoice: {
    paddingInlineStart: 'calc(var(--spacing) * 2)',
  },

  relative: { position: 'relative' },
  navLabel: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  flexFill: { minWidth: 0, flex: '1 1 0%' },
  currentInk: { color: 'currentColor' },
  nativeControl: {
    outlineStyle: { default: 'none', '@media (forced-colors: active)': 'solid' },
    outlineWidth: { default: null, '@media (forced-colors: active)': '2px' },
    outlineColor: { default: null, '@media (forced-colors: active)': 'transparent' },
    outlineOffset: { default: null, '@media (forced-colors: active)': '2px' },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  unselectable: { userSelect: 'none' },
  disabledControl: {
    pointerEvents: 'none',
    cursor: 'default',
    color: 'hsl(var(--sidebar-foreground-muted) / 0.6)',
  },
  accessibleLabel: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    margin: '-1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
  navControl: {
    display: 'flex',
    width: '100%',
    userSelect: 'none',
    alignItems: 'center',
    textAlign: 'left',
    outlineStyle: { default: 'none', '@media (forced-colors: active)': 'solid' },
    outlineWidth: { default: null, '@media (forced-colors: active)': '2px' },
    outlineColor: { default: null, '@media (forced-colors: active)': 'transparent' },
    outlineOffset: { default: null, '@media (forced-colors: active)': '2px' },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  navGapDesktop: { gap: themeSpace[1.5] },
  navGapMobile: { gap: themeSpace[2] },
  glass: {
    position: 'relative',
    overflow: 'hidden',
    borderRadius: themeRadius.xl,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--sidebar-border) / 0.8)',
    backgroundColor: 'hsl(var(--sidebar) / 0.8)',
    color: themeColors.sidebarForeground,
    boxShadow: themeShadow.xs,
  },
  trayPadding: { padding: themeSpace[1] },
  trayItem: { marginBottom: { default: themeSpace[1], ':last-child': 0 } },
  chatsPadding: { paddingTop: themeSpace[2] },
  viewportDesktop: {
    paddingInline: themeSpace[1.5],
    paddingBottom: themeSpace[3],
    scrollPaddingTop: STICKY_SECTION_HEADER_CLEARANCE,
  },
  viewportMobile: {
    scrollPaddingTop: STICKY_SECTION_HEADER_CLEARANCE,
    paddingLeft: 'calc(12px + env(safe-area-inset-left, 0px))',
    paddingRight: 'calc(12px + env(safe-area-inset-right, 0px))',
  },

  focusRing: {
    boxShadow: { default: null, ':focus-visible': 'inset 0 0 0 2px hsl(var(--sidebar-ring))' },
  },
  /** A navigation row's own box. */
  navRow: { position: 'relative', display: 'flex', width: '100%', alignItems: 'center' },
  /** The navigation row's icon slot. */
  navIcon: {
    display: 'flex',
    height: themeSpace[5],
    width: themeSpace[4],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    transitionProperty:
      'color, background-color, border-color, text-decoration-color, fill, stroke',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  /** The icon rests one step quieter than the label. */
  navIconIdle: {
    color: {
      default: themeColors.sidebarForegroundMuted,
      '@media (hover: hover)': { [stylex.when.ancestor(':hover')]: 'currentColor' },
    },
  },
  /** A navigation row's trailing control. */
  navAction: { position: 'absolute', right: themeSpace[1], display: 'flex', alignItems: 'center' },
  /** A clipped label. */
  clipped: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  /** The workspace switcher's trailing count. */
  switcherMeta: {
    marginLeft: 'auto',
    flexShrink: 0,
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.mutedForeground,
  },
  /** The plan gives way before the workspace's name does. */
  switcherPlan: { flexShrink: 9999 },
  /** A name with a line under it, as tall as the two need. */
  switcherLines: {
    display: 'grid',
    minWidth: 0,
    gridTemplateColumns: 'minmax(0, 1fr)',
    paddingBlock: themeSpace[1.5],
  },
  switcherDetail: { color: themeColors.mutedForeground },
  /** Right-aligned circular unread badge on navigation rows (e.g. Bot). */
  navUnreadBadge: {
    marginLeft: 'auto',
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '18px',
    height: '18px',
    paddingInline: '5px',
    borderRadius: themeRadius.full,
    backgroundColor: themeColors.primary,
    color: themeColors.primaryForeground,
    fontSize: text.captionSize,
    fontWeight: themeFontWeight.semibold,
    lineHeight: 1,
    fontVariantNumeric: 'tabular-nums',
    userSelect: 'none',
  },
  /** The sidebar's own plane. */
  shell: {
    position: 'relative',
    height: '100%',
    userSelect: 'none',
    backgroundColor: themeColors.sidebar,
    color: themeColors.sidebarForeground,
  },
  /** The column the sidebar's rows live in. */
  column: {
    position: 'relative',
    display: 'flex',
    height: '100%',
    flexDirection: 'column',
    overflow: 'hidden',
  },
  /** The header row. */
  header: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[2],
  },
  headerHidden: { display: 'none' },
  headerDesktop: { height: themeSpace[11], paddingInline: themeSpace[1.5] },
  headerDesktopRail: {
    boxSizing: 'border-box',
    height: themeSpace[11],
    flexShrink: 0,
  },
  headerMobile: {
    paddingTop: 'calc(12px + var(--safe-area-top))',
    paddingInlineStart: 'calc(12px + var(--safe-area-left))',
    paddingInlineEnd: 'calc(12px + var(--safe-area-right))',
  },
  /** The wordmark. */
  wordmark: {
    userSelect: 'none',
    paddingInlineStart: '9px',
    fontSize: '18px',
    fontWeight: themeFontWeight.semibold,
    lineHeight: 1,
    letterSpacing: '-0.03em',
    color: themeColors.reading,
  },
  /** The header's trailing buttons. */
  headerActions: {
    marginLeft: 'auto',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[0.5],
  },
  /** The navigation rows' column. */
  navColumn: { display: 'flex', flexDirection: 'column', gap: '1px' },
  navColumnDesktop: { paddingInline: themeSpace[1.5] },
  navColumnRail: { marginTop: themeSpace[1] },
  navColumnAboveFilter: { marginBottom: themeSpace[1.5] },
  navColumnMobile: {
    marginTop: themeSpace[2],
    paddingInlineStart: 'calc(12px + var(--safe-area-left))',
    paddingInlineEnd: 'calc(12px + var(--safe-area-right))',
  },
  /** The scroll area's own column. */
  scrollColumn: {
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    // Keep internal row and sticky-header z-indices inside the scroll list so
    // they never paint over sibling sidebar chrome (such as floating banners).
    isolation: 'isolate',
  },
  scrollColumnDesktop: { marginTop: themeSpace[3] },
  railScrollColumn: { marginTop: themeSpace[1] },
  scrollColumnMobile: {
    marginTop: themeSpace[4],
    paddingBottom: 'calc(12px + env(safe-area-inset-bottom, 0px))',
  },
  /** The empty state's own column. */
  emptyState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    paddingInline: themeSpace[6],
    paddingBottom: themeSpace[5],
    paddingTop: themeSpace[7],
    textAlign: 'center',
  },
  /** The empty state's mark. */
  emptyMark: {
    display: 'flex',
    height: themeSpace[9],
    width: themeSpace[9],
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.xl,
    backgroundColor: 'hsl(var(--sidebar-accent))',
    color: themeColors.sidebarForegroundMuted,
    boxShadow: 'inset 0 0 0 1px hsl(var(--sidebar-border) / 0.6)',
  },
  emptyMarkGlyph: { width: themeSpace[4], height: themeSpace[4] },
  emptyTitle: {
    marginTop: themeSpace[3],
    maxWidth: '220px',
    fontWeight: themeFontWeight.medium,
    color: themeColors.sidebarForeground,
    textWrap: 'balance',
  },
  emptyDescription: {
    marginTop: themeSpace[0.5],
    maxWidth: '220px',
    color: themeColors.sidebarForegroundMuted,
    textWrap: 'pretty',
  },
  /** A floating panel above the bottom dock. */
  floating: {
    pointerEvents: 'none',
    position: 'absolute',
    zIndex: 10,
  },
  floatingMobile: {
    bottom: themeSpace[12],
    left: 'calc(16px + var(--safe-area-left))',
  },
  floatingDesktop: { bottom: '44px', left: themeSpace[3], right: themeSpace[3] },
  floatingDesktopRail: { bottom: themeSpace[3], left: themeSpace[3], right: themeSpace[3] },
  floatingContent: { pointerEvents: 'auto' },
  /** The workspace identity row on mobile. */
  identityMobile: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[2],
    borderRadius: themeRadius.lg,
    paddingInline: themeSpace[2],
    paddingBlock: themeSpace[1.5],
    textAlign: 'left',
    height: themeSpace[9],
    color: {
      default: themeColors.sidebarForeground,
      [DARK_SCOPE]: 'color-mix(in oklab, hsl(var(--sidebar-foreground) / 1) 75%, transparent)',
    },
  },
  /** The repository section's header. */
  repoHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    paddingInline: themeSpace[1],
    fontWeight: themeFontWeight.medium,
    color: themeColors.sidebarForegroundMuted,
  },
  repoHeaderGlyph: { width: themeSpace[3.5], height: themeSpace[3.5] },
  repoHeaderAction: { marginLeft: 'auto', flexShrink: 0 },
  /** A repository's own row. */
  repoRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    borderRadius: themeRadius.lg,
    paddingInline: themeSpace[2],
    paddingBlock: themeSpace[2],
  },
  repoRowIdle: {
    color: themeColors.sidebarForegroundMuted,
    backgroundColor: { default: 'transparent', ':hover': themeColors.sidebarHover },
  },
  repoRowSelected: {
    color: themeColors.sidebarSelectionForeground,
    backgroundColor: themeColors.sidebarSelection,
  },
  repoDot: {
    height: themeSpace[2],
    width: themeSpace[2],
    borderRadius: themeRadius.full,
    backgroundColor: themeColors.sidebarBorder,
  },
  repoTitle: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  repoAge: { flexShrink: 0, color: themeColors.sidebarForegroundMuted },
  /** The pinned section's own column. */
  pinnedStack: { paddingTop: themeSpace[1] },
  pinnedStackCollapsed: { paddingTop: themeSpace[1], paddingBottom: themeSpace[1] },
  pinnedStackOpen: { paddingTop: themeSpace[1], paddingBottom: themeSpace[3] },
  /** The floating content's own box. */
  floatGlyph: { width: '100%', height: '100%' },
  /** The shell's own glyphs. */
  glyph16: { width: themeSpace[4], height: themeSpace[4] },
  glyph12: { width: themeSpace[3], height: themeSpace[3] },
  glyph14Spaced: { width: themeSpace[3.5], height: themeSpace[3.5], marginRight: themeSpace[1.5] },
  railGlyph: { width: themeSpace[5], height: themeSpace[5] },
  glyphBox16: {
    display: 'flex',
    width: themeSpace[4],
    height: themeSpace[4],
    alignItems: 'center',
    justifyContent: 'center',
  },
  glyphBox20: {
    display: 'flex',
    width: themeSpace[5],
    height: themeSpace[5],
    alignItems: 'center',
    justifyContent: 'center',
  },
  glyphFull: { width: '100%', height: '100%' },
  /** The desktop workspace row. */
  desktopIdentity: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[1.5],
    textAlign: 'left',
    outlineStyle: 'none',
    transitionProperty:
      'color, background-color, border-color, text-decoration-color, fill, stroke',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  /** The mobile workspace row's hover. */
  identityMobileHover: {
    backgroundColor: {
      default: 'transparent',
      ':hover': themeColors.sidebarHover,
      ':is([aria-expanded="true"])': themeColors.sidebarHover,
    },
    color: {
      default: themeColors.sidebarForeground,
      [DARK_SCOPE]: 'color-mix(in oklab, hsl(var(--sidebar-foreground) / 1) 75%, transparent)',
      ':hover': {
        default: themeColors.sidebarHoverForeground,
        [DARK_SCOPE]: 'color-mix(in oklab, hsl(var(--sidebar-foreground) / 1) 75%, transparent)',
      },
      ':is([aria-expanded="true"])': {
        default: themeColors.sidebarHoverForeground,
        [DARK_SCOPE]: 'color-mix(in oklab, hsl(var(--sidebar-foreground) / 1) 75%, transparent)',
      },
    },
  },
  /** The workspace identity's own box and name. */
  identityBox: { minWidth: 0, flexGrow: 1, flexShrink: 1, flexBasis: '0%' },
  identityRow: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    alignItems: 'center',
    gap: themeSpace[2],
  },
  identityIconSlot: {
    display: 'flex',
    height: themeSpace[5],
    width: themeSpace[4],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  identityName: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: themeFontWeight.medium,
  },
  /** A group label's type: a sentence, not a shout. */
  groupLabelType: {
    textTransform: 'none',
    fontWeight: 400,
    letterSpacing: '0rem',
  },
  /** The repository section's own column. */
  repoStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[3],
    paddingTop: themeSpace[1],
  },
  repoGroup: { display: 'flex', flexDirection: 'column', gap: themeSpace[2] },
  pinnedBottom: { paddingBottom: themeSpace[1] },
});

export type LoroSidebarNavKey = 'home' | 'bot' | 'archive' | 'schedules' | 'today' | 'prs';

export type LoroSidebarChatScope = 'my' | 'team';
export type LoroSidebarOrganizeMode = SidebarOrganizeMode;

export type LoroSidebarWorkspace = {
  id: string;
  slug?: string;
  name: string;
  logo?: string | null;
  /** Paid plan tier for the Plus/Enterprise badge; null/undefined = free. */
  planTier?: 'plus' | 'enterprise' | null;
  /** Member count, when known (the active workspace). Shown in the switcher header. */
  memberCount?: number | null;
  /** Listed as end-to-end encrypted: a lock beside the name, explained on hover. */
  encrypted?: boolean;
  /** Where the workspace lives or why it cannot open, in place of its plan. */
  note?: string;
  /** What opening it takes first, on its own line under the name. */
  detail?: ReactNode;
  /** Takes the workspace off the list, from its right-click menu. Its files stay. */
  onRemove?: () => void;
};

export type LoroSidebarRepoItemDelta = {
  add: number;
  del: number;
};

export type LoroSidebarRepoItem = {
  id: string;
  title: string;
  ageLabel?: string;
  lineChange?: LoroSidebarRepoItemDelta;
  isSelected?: boolean;
};

export type LoroSidebarRepoSection = {
  id: string;
  repoFullName: string;
  items: LoroSidebarRepoItem[];
};

export type LoroSidebarChatItem = {
  id: string;
  title: string;
  ageLabel?: string;
  isUnread?: boolean;
};

export type LoroSidebarLabels = {
  home: string;
  schedules: string;
  docs: string;
  joinCommunity: string;
  feedback: string;
  bugReport: string;
  myChats: string;
  teamChats: string;
  onlyChats: string;
  switchWorkspace: string;
  createWorkspace: string;
  inviteMembers: string;
  connectGithubRepo: string;
  planPlus: string;
  planEnterprise: string;
  planFree: string;
  pinned: string;
  connectionLoading: string;
  connectionReconnecting: string;
  connectionOffline: string;
  workspaceSyncing: string;
  filter: SidebarFilterLabels;
  updated: SidebarUpdatedSessionListLabels;
};

export interface LoroSidebarProps {
  className?: string;
  xstyle?: stylex.StyleXStyles;

  workspaceName: string;
  userEmail: string;
  workspaces: LoroSidebarWorkspace[];
  currentWorkspaceId: string;
  /** Stable workspace key for restoring the scroll viewport after a desktop remount. */
  scrollStateKey?: string | null;
  /**
   * Whether the workspace identity opens the switch/create menu. Platforms
   * without the `multiWorkspace` capability render the identity as a static
   * nameplate so the unavailable product concept has no mouse or keyboard
   * affordance.
   */
  workspaceSwitcherEnabled?: boolean;
  /** Items of the workspace menu below the list, before the cloud ones. */
  workspaceMenuItems?: ReactNode;
  /** Off where no cloud workspace is open: hides invite and repository linking. */
  workspaceCloudActionsEnabled?: boolean;
  connectionUiState?: 'online' | 'loading' | 'offline' | 'reconnecting';
  /** Hover text for the Offline mark, supplied as a leaf so its clock never
   * re-renders the sidebar. */
  offlineDetail?: ReactNode;
  /**
   * The network may already be online while the target workspace runtime and
   * metadata are still converging. Keep that scoped readiness visible in the
   * workspace identity instead of incorrectly presenting it as ready.
   */
  workspaceSyncing?: boolean;
  isElectron?: boolean;
  isElectronMacOS?: boolean;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;

  activeNav?: LoroSidebarNavKey | null;

  deviceRequestsBanner?: ReactNode;
  topContent?: ReactNode;
  /** Trailing attention badge count on the standalone Bot nav entry. */
  botBadge?: number;
  /** Whether the user has completed Bot onboarding in this workspace. */
  hasBot?: boolean;
  /** User-chosen name of their Bot; replaces "Bot" in the sidebar once created. */
  botName?: string | null;
  /** Optional custom circular avatar URL/data URL for the user's Bot. */
  botAvatarUrl?: string | null;
  /** Collapsible specialist Bots section rendered at the top of the scrolling list. */
  specialistBotsSlot?: ReactNode;
  /** The filter trigger element rendered in-flow on the first visible section
      header. Caller-owned so its open state survives remounting between slots. */
  desktopFilterAction?: ReactNode;
  /** Desktop only: the applied filter (Owner is …), held above the scrolling list. */
  desktopFilterBar?: ReactNode;
  /**
   * Desktop only: `F` pressed inside the sidebar outside a text field. The
   * caller opens its people filter, as Linear's filter shortcut does.
   */
  onFilterShortcut?: () => void;
  /**
   * In-flow content rendered after {@link sessionListProps} inside the scroll
   * viewport (workspace mode only). LoroAppSidebar uses this to place the Chats
   * section below the Repositories list so Chats reads as the last section.
   * When present without top or pinned content, that section owns the desktop
   * filter action; the preceding list must not mount a second fallback action.
   */
  afterSessionListContent?: ReactNode;
  bottomFloatingContent?: ReactNode;
  /**
   * Optional desktop-only control replacing the footer Help menu button (used
   * for the persistent downloaded-update restart action). Mobile always keeps
   * the Help menu.
   */
  footerLeadingAction?: ReactNode;

  repoSections?: LoroSidebarRepoSection[];
  chats?: LoroSidebarChatItem[];
  sessionListProps?: SessionListProps;

  /**
   * How sidebar contents are grouped. 'workspace' (default) keeps the existing Chats /
   * Local Projects / Repositories layout. 'updated' renders {@link updatedItems} as
   * a single flat recency-sorted "Chats" list; 'status' renders the same items split
   * into status groups. In either, {@link topContent} and {@link sessionListProps}
   * are not rendered.
   */
  organizeMode?: LoroSidebarOrganizeMode;
  /** Current chat scope (My Tasks / All Tasks). Surfaced in the footer filter popover. */
  chatScope?: LoroSidebarChatScope;
  /** All Tasks narrowed to chosen people or machines; the empty state then offers to show every task. */
  chatScopeNarrowed?: boolean;
  /** Clears every active task filter (owner and machine) from the empty-state action. */
  onClearNarrowedFilters?: () => void;
  /**
   * Items rendered when {@link organizeMode} is 'updated' or 'status', and the
   * source of the Later and Settled sections every organize mode ends with.
   */
  updatedItems?: SidebarUpdatedItem[];
  /**
   * The shared layout's Focus, Later and Settled rows: the Status view renders
   * them as laid out, and the other organize modes end with its Later and
   * Settled sections.
   */
  statusTiers?: SidebarStatusTiers;
  /** Pinned sessions rendered as a dedicated section above every organize mode. */
  pinnedItems?: SidebarUpdatedItem[];
  /** Whether the dedicated pinned section is collapsed. */
  pinnedSectionCollapsed?: boolean;
  /**
   * Pinned sessions split into pin sections, default section first. When
   * omitted, {@link pinnedItems} renders as the single default section.
   */
  pinnedSections?: SidebarPinnedSection[];
  /** Folded user pin sections, by section id (the default uses `pinnedSectionCollapsed`). */
  collapsedPinSectionIds?: Readonly<Record<string, boolean>>;
  /**
   * Rows the current sidebar scope hides from each pin section, keyed by
   * `pinSectionKey(section.id)` (`'default'` for the default section). An
   * expanded section with hidden rows says so under its rows.
   */
  pinnedHiddenCounts?: Readonly<Record<string, number>>;
  onTogglePinSection?: (sectionId: string) => void;
  /** Pin sections hidden on this device, by `pinSectionKey(section.id)`. */
  hiddenPinSectionKeys?: Readonly<Record<string, boolean>>;
  onSetPinSectionHidden?: (sectionKey: string, hidden: boolean) => void;
  /** Extra top-level rows revealed per pin section, keyed by `pinSectionKey(section.id)`. */
  pinnedRevealedRows?: Readonly<Record<string, number>>;
  onShowMorePinSection?: (sectionKey: string) => void;
  onShowLessPinSection?: (sectionKey: string) => void;
  /** Create, rename, delete and move between pin sections; absent hides those controls. */
  pinSectionActions?: SidebarPinSectionActions;
  /** Selected item id used to highlight a row in 'updated' mode. */
  updatedSelectedItemId?: string | null;
  /** Per-bucket collapse state for the 'updated' organize mode. */
  updatedBucketsCollapsed?: Partial<Record<SidebarUpdatedBucketKey, boolean>>;
  /**
   * Per-bucket incremental reveal for the 'updated' organize mode. Buckets
   * above the threshold default to a compact preview; each entry counts extra
   * top-level rows "Show more" has uncovered beyond it.
   */
  updatedRevealedRows?: Partial<Record<SidebarUpdatedBucketKey, number>>;
  /**
   * Loading state for the 'updated' organize mode. When true and there are no
   * items yet, the list renders a skeleton instead of the empty state — keeps
   * the visual contract aligned with `SessionList.isLoading` in Workspace mode.
   */
  updatedIsLoading?: boolean;
  /** Whether Updated-mode rows show their project mark and name below the title. */
  showUpdatedProjectNames?: boolean;
  onShowUpdatedProjectNamesChange?: (next: boolean) => void;
  /** Whether rows with a branch show the branch segment on their meta line. */
  showBranchNames?: boolean;
  onShowBranchNamesChange?: (next: boolean) => void;
  /** Project view: whether projects without Session rows are hidden. */
  hideEmptyProjects?: boolean;
  onHideEmptyProjectsChange?: (next: boolean) => void;
  /** Sweep every unread row in the current task scope into a read receipt. */
  onMarkAllRead?: () => void;
  onMarkSectionRead?: MarkSectionRead;
  onArchiveSettled?: ArchiveSettled;
  hasUnreadItems?: boolean;
  onOrganizeModeChange?: (mode: LoroSidebarOrganizeMode) => void;
  onChatScopeChange?: (scope: LoroSidebarChatScope) => void;
  onSelectUpdatedItem?: (id: string, tabSessionId?: string) => void;
  onTogglePinnedSection?: () => void;
  onToggleUpdatedBucket?: (key: SidebarUpdatedBucketKey) => void;
  onShowMoreUpdatedRows?: (key: SidebarUpdatedBucketKey) => void;
  onShowLessUpdatedRows?: (key: SidebarUpdatedBucketKey) => void;
  /**
   * Archive a session from the 'updated' organize mode. Mirrors `sessionListProps.onArchiveSession`
   * so both organize modes share the same destination handler.
   */
  onArchiveUpdatedItem?: (id: string) => void;
  /** Mark a read session unread in the desktop Updated/Pinned lists. */
  onMarkUpdatedItemUnread?: (id: string) => void;
  /** Rename an Updated row through the shared Rename Chat dialog. */
  onRenameUpdatedItem?: (id: string, nextTitle: string) => void | Promise<void>;
  /** Attach, reparent, or detach (`null`) an Updated/Status/Pinned conversation's logical parent. */
  onSetUpdatedItemParentConversation?: (
    id: string,
    parentConversationId: string | null
  ) => void | Promise<void>;
  /** Toggle pin for an Updated row. Mirrors `sessionListProps.onTogglePinSession`. */
  onToggleUpdatedItemPinned?: (id: string, nextPinned: boolean) => void;
  /** Snooze a session into Status Later until `snoozedUntil` (epoch ms). */
  onSnoozeUpdatedItem?: (id: string, snoozedUntil: number) => void;
  /** Mark a session as settled into Status Settled. */
  onSettleUpdatedItem?: (id: string) => void;
  /** Restore a snoozed or settled session back into Status Focus. */
  onMoveUpdatedItemToFocus?: (id: string) => void;
  /** Reorder, restore or unpin (via drag) a session into Status Focus at `toIndex`. */
  onDropFocusItem?: (id: string, toIndex: number) => void;
  /**
   * The synced server clock the Status view was laid out at; rows, tiers and
   * countdowns use it so they agree with the planned drops. Defaults to a local tick.
   */
  statusNow?: Date;
  /** Copy session URL for an Updated row. Mirrors `sessionListProps.onCopySessionUrl`. */
  onCopyUpdatedItemUrl?: (id: string) => void;
  /** Share an Updated row with the team. Mirrors `sessionListProps.onShareSessionWithTeam`. */
  onShareUpdatedItemWithTeam?: (id: string) => void;
  /** Open PR for a github Updated row. Mirrors `sessionListProps.onOpenPullRequest`. */
  onOpenUpdatedItemPullRequest?: (request: SessionListPullRequestOpen) => void;
  getUpdatedItemHref?: (id: string) => string | undefined;

  labels?: Partial<LoroSidebarLabels>;

  onWorkspaceSelected?: (workspaceId: string) => void;
  onCreateWorkspaceClicked?: () => void;
  /** The switcher offers to invite people only where this is given. */
  onInviteClicked?: () => void;
  onLinkRepoClicked?: () => void;
  onHomeClicked?: () => void;
  /** Opens the workspace's standalone Bot main interface. */
  onBotClicked?: () => void;
  onArchiveClicked?: () => void;
  /** Shows "Since you came" in the help menu; absent out of its season. */
  onAnnualReviewClicked?: (from: Element | undefined) => void;
  /** Shows the Schedules entry; absent where there is nowhere to go. */
  onSchedulesClicked?: () => void;
  /** Shows the Today entry (specs/today-outline.md). */
  onTodayClicked?: () => void;
  /** Shows the Pull Requests overview entry. */
  onPullRequestsClicked?: () => void;
  /** Optional navigation entries hidden by the user on this device. */
  hiddenNavItems?: readonly CustomizableSidebarNavItem[];
  /** Hides an optional navigation entry from the sidebar via its context menu. */
  onHideNavItem?: (item: CustomizableSidebarNavItem) => void;
  /** Opens Sidebar navigation customization in Preferences. */
  onCustomizeSidebarNav?: () => void;
  onSettingsClicked?: () => void;
  onSettingsIntent?: () => void;
  settingsIcon?: ReactNode;
  onDocsClicked?: () => void;
  onGithubClicked?: () => void;
  onJoinCommunityClicked?: () => void;
  onFeedbackClicked?: () => void;
  onBugReportClicked?: () => void;
  onChatScopeChanged?: (scope: LoroSidebarChatScope) => void;
  onWidthChange?: (width: number) => void;
  /**
   * When true, the sidebar renders nothing (fully hidden). Mobile ignores this —
   * mobile uses the drawer instead. Drag-to-collapse and the workspace-row
   * hover button both fire `onRequestCollapse` to set this externally.
   */
  collapsed?: boolean;
  /**
   * Fired when the user requests collapsing the sidebar (drag past threshold,
   * hover-reveal button on the workspace row, or keyboard shortcut at parent).
   */
  onRequestCollapse?: () => void;
  /**
   * Overlay presentation for the compact desktop layout: fluid width owned by
   * the caller's wrapper, no resize sash. Desktop chrome stays desktop —
   * unlike `isMobile`, which swaps in touch chrome and safe-area insets.
   */
  overlay?: boolean;
  /**
   * Desktop with Bots: the first navigation level stands in its own column and
   * this one holds only the list it chose. Absent keeps every entry here.
   */
  rail?: LoroSidebarRail;
}

export interface LoroSidebarRail {
  /** Where the first level mounts; it outlives this column being collapsed. */
  readonly container: HTMLElement;
  /** The list shown in this column. */
  readonly section: NavigationSection;
  /** Whether the page on screen belongs to that list, or stands beside it. */
  readonly sectionIsCurrent: boolean;
  readonly onSectionClicked: (section: NavigationSection) => void;
  /** Unread messages and tasks waiting for the user, over every Bot. */
  readonly botBadge: number;
  readonly botList: ReactNode;
  readonly onCreateBot: () => void;
  readonly onAddProvider: () => void;
  readonly onConnectFolder?: () => void;
  readonly onConnectGithub?: () => void;
}

/**
 * Dragging past this width collapses the sidebar. On wide mobile layouts, a
 * finger drag stops at the minimum so it can safely make the sidebar narrower.
 */
const COLLAPSE_DRAG_THRESHOLD = 160;
const KEYBOARD_RESIZE_STEP = 16;

const resizeStyles = stylex.create({
  handle: {
    position: 'absolute',
    right: '-3.5px',
    top: radius.large,
    bottom: `calc(${space[8]} + ${space[2]})`,
    zIndex: 20,
    width: '7px',
    cursor: 'col-resize',
    touchAction: 'none',
    color: colors.label,
    '--sidebar-resize-opacity': {
      default: 0,
      ':hover': 0.42,
      ':focus-visible': 0.65,
    },
  },
  dragging: {
    '--sidebar-resize-opacity': 0.56,
  },
  feedback: {
    position: 'absolute',
    insetBlock: 0,
    left: '50%',
    width: '1px',
    transform: 'translateX(-50%)',
    borderRadius: radius.full,
    backgroundImage: 'linear-gradient(to bottom, transparent, currentColor, transparent)',
    pointerEvents: 'none',
    opacity: 'var(--sidebar-resize-opacity)',
  },
  touchTarget: {
    display: 'grid',
    position: 'absolute',
    top: '50%',
    left: '50%',
    transform: 'translate(-50%, -50%)',
    width: '44px',
    height: '44px',
    placeItems: 'center',
  },
  touchGrip: {
    width: '3px',
    height: space[6],
    borderRadius: radius.full,
    backgroundColor: 'currentColor',
    opacity: 'max(0.46, var(--sidebar-resize-opacity))',
  },
});

const footerStyles = stylex.create({
  layout: { display: 'flex', flexShrink: 0, alignItems: 'center', justifyContent: 'space-between' },
  mobile: {
    borderTopWidth: '0.5px',
    borderTopStyle: 'solid',
    borderTopColor: themeColors.sidebarBorder,
    paddingLeft: 'calc(6px + var(--safe-area-left))',
    paddingRight: 'calc(12px + var(--safe-area-right))',
    paddingTop: themeSpace[1],
    paddingBottom: themeSpace[2],
  },
  paddingDesktop: { paddingInline: themeSpace[2.5], paddingBlock: themeSpace[1.5] },
  desktop: { columnGap: space[1] },
  workspace: { display: 'flex', minWidth: 0, flex: 1, alignItems: 'center' },
  actions: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: space[1],
  },
  /** The current page's button on mobile; desktop uses `sidebarSurface.selected`. */
  selectedMobileAction: {
    display: 'inline-flex',
    backgroundColor: colors.selectedFill,
    borderRadius: radius.large,
  },
});

const defaultLabels: LoroSidebarLabels = {
  home: 'Home',
  schedules: 'Schedules',
  docs: 'Docs',
  joinCommunity: 'Join community',
  feedback: 'Feedback',
  bugReport: 'Report bug',
  myChats: 'My Tasks',
  teamChats: 'All Tasks',
  onlyChats: 'Chats',
  switchWorkspace: 'Switch workspace',
  createWorkspace: 'Create workspace',
  inviteMembers: 'Invite members',
  connectGithubRepo: 'Connect GitHub repo',
  planPlus: 'Plus',
  planEnterprise: 'Enterprise',
  planFree: 'Free',
  pinned: 'Pinned',
  connectionLoading: 'Loading',
  connectionReconnecting: 'Reconnecting',
  connectionOffline: 'Offline',
  workspaceSyncing: 'Syncing workspace…',
  filter: {
    triggerAriaLabel: 'Filter sidebar',
    groupLabel: 'View',
    tasksLabel: 'Tasks',
    organizeProject: 'Project',
    organizeUpdated: 'Updated',
    organizeStatus: 'Status',
    updatedProjectNames: 'Show Project',
    showBranchNames: 'Show Branch',
    hideEmptyProjects: 'Hide Empty Projects',
    showMyTasks: 'My Tasks',
    showAllTasks: 'All Tasks',
    memberYou: 'You',
    machinesLabel: 'Machine',
    allMachines: 'All Machines',
    machineOffline: 'Offline',
    machineThisDevice: 'This device',
    emptyMyTasks: 'No tasks match this view',
    emptyMyTasksHint: 'Try showing every task in this workspace.',
    emptyAllTasks: 'No tasks yet',
    emptyAllTasksHint: 'Tasks in this workspace will appear here.',
    showAllTasksAction: 'Show all tasks',
    actionsHeading: 'Actions',
    markAllRead: 'Mark all as read',
  },
  updated: {
    heading: 'Chats',
    emptyTitle: 'Nothing yet',
    emptyDescription: 'Start a chat or open a worktree to see it here.',
  },
};

const defaultRepoSections: LoroSidebarRepoSection[] = [
  {
    id: 'repo-1',
    repoFullName: 'loro-dev/loro',
    items: [
      {
        id: 'task-1',
        title: 'Browser notifications',
        ageLabel: '1d',
        lineChange: { add: 123, del: 912 },
        isSelected: true,
      },
      {
        id: 'task-2',
        title: 'Flock meta persistence',
        ageLabel: '2d',
        lineChange: { add: 456, del: 12 },
      },
      {
        id: 'task-3',
        title: 'Why frontend crash',
        ageLabel: '1w',
      },
    ],
  },
  {
    id: 'repo-2',
    repoFullName: 'loro-dev/lody',
    items: [
      {
        id: 'task-4',
        title: 'Fix Data Persistence Issue',
        ageLabel: '10m',
        lineChange: { add: 456, del: 12 },
      },
      {
        id: 'task-5',
        title: 'Delete outdated comments',
        ageLabel: '12m',
        lineChange: { add: 0, del: 172 },
      },
    ],
  },
];

const defaultChats: LoroSidebarChatItem[] = [
  { id: 'chat-1', title: 'Temperature of the sun', ageLabel: '1h', isUnread: true },
  { id: 'chat-2', title: 'How to design workflow', ageLabel: '2h', isUnread: true },
];

function ageLabelToDate(label: string | undefined, now: Date): Date {
  if (!label) return now;

  const match = label.trim().match(/^(\d+)(mo|[mhdwy])$/);
  if (!match) return now;

  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return now;

  const unit = match[2];
  const minuteMs = 60_000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;

  const deltaMs =
    unit === 'm'
      ? amount * minuteMs
      : unit === 'h'
        ? amount * hourMs
        : unit === 'd'
          ? amount * dayMs
          : unit === 'w'
            ? amount * 7 * dayMs
            : unit === 'mo'
              ? amount * 30 * dayMs
              : amount * 365 * dayMs;

  return new Date(now.getTime() - deltaMs);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function GlassSurface({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className={cn(stylex.props(shellStyles.glass).className, className)}>
      <div {...stylex.props(shellStyles.relative)}>{children}</div>
    </div>
  );
}

type WorkspaceIdentityStatus = 'loading' | 'reconnecting' | 'offline' | 'syncing';

function ConnectionPill({
  state,
  labels,
  offlineDetail,
}: {
  state: WorkspaceIdentityStatus;
  labels: Pick<
    LoroSidebarLabels,
    'connectionLoading' | 'connectionReconnecting' | 'connectionOffline' | 'workspaceSyncing'
  >;
  /** Hover text for Offline: how long, and what this machine can still do. */
  offlineDetail?: ReactNode;
}) {
  const isLoading = state !== 'offline';
  const label =
    state === 'syncing'
      ? labels.workspaceSyncing
      : state === 'reconnecting'
        ? labels.connectionReconnecting
        : state === 'loading'
          ? labels.connectionLoading
          : labels.connectionOffline;
  const badge = (
    <Badge
      tone={isLoading ? 'running' : 'danger'}
      icon={isLoading ? <WorkingGrid {...stylex.props(shellStyles.glyph12)} /> : undefined}
      aria-label={label}
      data-workspace-status={state}
    >
      {label}
    </Badge>
  );
  if (state !== 'offline' || !offlineDetail) return badge;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={<span {...stylex.props(themeStyles.row)}>{badge}</span>} />
      <Tooltip.Content side="bottom" xstyle={themeStyles.glyph}>
        {offlineDetail}
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

type IconButtonProps = {
  active?: boolean;
  className?: string;
  label: string;
  children: ReactNode;
} & Omit<ComponentPropsWithoutRef<'button'>, 'children' | 'className' | 'type'>;

const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { active = false, className, label, children, ...buttonProps }: IconButtonProps,
  ref
) {
  const isMobile = useIsMobile();
  if (!isMobile) {
    // Desktop: the navigation rows' ink and fills, not the generic ghost
    // button's, so the footer reads as the header's sibling.
    return (
      <button
        ref={ref}
        type="button"
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        className={cn(
          stylex.props(
            sidebarSurface.iconButton,
            active && sidebarSurface.selected,
            shellStyles.unselectable,
            shellStyles.nativeControl,
            shellStyles.focusRing
          ).className,
          className
        )}
        {...buttonProps}
      >
        <span {...stylex.props(shellStyles.glyphBox16)}>{children}</span>
        <span {...stylex.props(shellStyles.accessibleLabel)}>{label}</span>
      </button>
    );
  }
  const button = (
    <Button
      ref={ref}
      type="button"
      variant="ghost"
      size="small"
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      height="calc(var(--spacing) * 12)"
      width="calc(var(--spacing) * 12)"
      className={className}
      {...buttonProps}
    >
      <span {...stylex.props(shellStyles.glyphBox20)}>{children}</span>
      <span {...stylex.props(shellStyles.accessibleLabel)}>{label}</span>
    </Button>
  );
  return active ? (
    <span {...stylex.props(footerStyles.selectedMobileAction)}>{button}</span>
  ) : (
    button
  );
});

/** The live binding for a command in registry syntax, or null when unbound. */
function useCommandBinding(id: ShortcutCommandId): string | null {
  const binding = useSyncExternalStore(
    (onChange) => commands.subscribe(onChange),
    // A string, not the array: `getKeybindingsFor` allocates, and an unstable
    // snapshot would re-render forever.
    () => commands.getKeybindingsFor(id)[0] ?? '',
    () => ''
  );
  return binding || null;
}

const preloadTodayRoute = () => {
  void loadTodayPage().catch(() => {});
};
const preloadPrsRoute = () => {
  void loadPrOverviewView().catch(() => {});
};
const preloadArchiveRoute = () => {
  void loadArchiveView().catch(() => {});
};

export function NavButton({
  active,
  isMobile,
  label,
  icon,
  onClick,
  onPointerEnter,
  onFocus,
  action,
  badge,
  shortcut,
}: {
  active: boolean;
  isMobile: boolean;
  label: ReactNode;
  icon: ReactNode;
  onClick?: () => void;
  onPointerEnter?: () => void;
  onFocus?: () => void;
  /** Unread/attention count badge rendered next to the label. */
  badge?: number;
  /**
   * The row's command binding (registry syntax), shown as key caps at the row's
   * end while it is hovered or focused, so the resting sidebar stays quiet.
   * Follows the live binding, so a rebound key is what it teaches.
   */
  shortcut?: string | null;
  /**
   * Trailing control (e.g. Tasks' quick-add `+`). A sibling of the row button,
   * never a child: a button inside a button is invalid markup, and the browser
   * would route the click to the row underneath it.
   */
  action?: ReactNode;
}) {
  return (
    <div {...stylex.props(shellStyles.navRow)}>
      <button
        type="button"
        onClick={onClick}
        onPointerEnter={onPointerEnter}
        onFocus={onFocus}
        className={cn(
          // Same size as the session titles below: a smaller label reads as
          // undersized next to its 16px icon.
          SIDEBAR_ROW_TEXT_CLASS,
          // Desktop rows share a +15px icon and +37px text column with the
          // project, repository, and session rows below them. Same brightness as
          // unselected session titles; hover changes the fill only.
          stylex.props(
            stylex.defaultMarker(),
            shellStyles.navControl,
            isMobile ? shellStyles.navGapMobile : shellStyles.navGapDesktop,
            sidebarSurface.row,
            // Desktop: the 20px icon slot plus 4px padding is the same 28px as a
            // Workspace conversation row (its 20px end slot sets that height), so
            // navigation and list share one rhythm. Touch keeps the taller target.
            isMobile ? sidebarSurface.tall : sidebarSurface.navSnug,
            !isMobile && sidebarSurface.navInset,
            active ? sidebarSurface.selected : sidebarSurface.hover,
            // Keep the label clear of the trailing control instead of letting it
            // truncate under it.
            Boolean(action) && sidebarSurface.navAction
          ).className,
          stylex.props(shellStyles.focusRing).className
        )}
      >
        {/* The slot is the 16px icon box itself, not a padded frame. On desktop,
            its +15px start and the label's +37px start match the list rows.
            Height stays 20px to keep the row's optical line. */}
        {/* Icons rest one step quieter than the label so the words lead; they
            come up to full ink with the hover or the selected fill. */}
        <span
          {...stylex.props(
            shellStyles.navIcon,
            active ? shellStyles.currentInk : shellStyles.navIconIdle
          )}
        >
          {icon}
        </span>
        <span {...stylex.props(shellStyles.navLabel)}>{label}</span>
        {badge !== undefined && badge > 0 ? (
          <span data-nav-unread-badge="" {...stylex.props(shellStyles.navUnreadBadge)}>
            {badge > 99 ? '99+' : badge}
          </span>
        ) : null}
        {shortcut && !isMobile ? <NavShortcut binding={shortcut} selected={active} /> : null}
      </button>
      {action ? <span {...stylex.props(shellStyles.navAction)}>{action}</span> : null}
    </div>
  );
}

function NavShortcut({ binding, selected }: { binding: string; selected: boolean }) {
  const held = useAtomValue(sidebarShortcutOverlayActiveAtom);
  return (
    <span data-nav-shortcut="" {...stylex.props(shortcutStyles.slot, held && shortcutStyles.held)}>
      <SidebarBindingPill binding={binding} selected={selected} />
    </span>
  );
}

export function getLoroSidebarFooterClassName(isMobile: boolean): string {
  return (
    stylex.props(footerStyles.layout, isMobile ? footerStyles.mobile : footerStyles.paddingDesktop)
      .className ?? ''
  );
}

export const DEFAULT_DESKTOP_SIDEBAR_WIDTH = 300;

/** Share the navigation width with the rail while preserving a usable list. */
export function getDefaultSidebarWidth(withRail: boolean) {
  return getNavigationSidebarDefaultWidth(
    DEFAULT_DESKTOP_SIDEBAR_WIDTH - (withRail ? NAVIGATION_RAIL_WIDTH : 0)
  );
}
export const MIN_DESKTOP_SIDEBAR_WIDTH = BOOT_SHELL_SIDEBAR_WIDTH.min;
export const MAX_DESKTOP_SIDEBAR_WIDTH = BOOT_SHELL_SIDEBAR_WIDTH.max;

export const LoroSidebar = memo(function LoroSidebar({
  className,
  xstyle,
  workspaceName,
  userEmail,
  workspaces,
  currentWorkspaceId,
  scrollStateKey,
  workspaceSwitcherEnabled = true,
  workspaceMenuItems,
  workspaceCloudActionsEnabled = true,
  connectionUiState,
  offlineDetail,
  workspaceSyncing = false,
  isElectron = false,
  isElectronMacOS = false,
  defaultWidth,
  minWidth,
  maxWidth = MAX_DESKTOP_SIDEBAR_WIDTH,
  activeNav = null,
  deviceRequestsBanner,
  topContent,
  botBadge,
  hasBot = false,
  botName,
  botAvatarUrl,
  specialistBotsSlot,
  desktopFilterAction,
  desktopFilterBar,
  onFilterShortcut,
  afterSessionListContent,
  bottomFloatingContent,
  footerLeadingAction = null,
  repoSections = defaultRepoSections,
  chats = defaultChats,
  sessionListProps,
  organizeMode = 'workspace',
  chatScope = 'my',
  chatScopeNarrowed = false,
  onClearNarrowedFilters,
  updatedItems,
  statusTiers,
  pinnedItems,
  pinnedSectionCollapsed = false,
  pinnedSections,
  collapsedPinSectionIds,
  pinnedHiddenCounts,
  onTogglePinSection,
  hiddenPinSectionKeys,
  onSetPinSectionHidden,
  pinnedRevealedRows,
  onShowMorePinSection,
  onShowLessPinSection,
  pinSectionActions,
  updatedSelectedItemId,
  updatedBucketsCollapsed,
  updatedRevealedRows,
  updatedIsLoading = false,
  showUpdatedProjectNames = true,
  onShowUpdatedProjectNamesChange,
  showBranchNames = false,
  onShowBranchNamesChange,
  hideEmptyProjects = true,
  onHideEmptyProjectsChange,
  onMarkAllRead,
  onMarkSectionRead,
  onArchiveSettled,
  hasUnreadItems = false,
  onOrganizeModeChange,
  onChatScopeChange,
  onSelectUpdatedItem,
  onTogglePinnedSection,
  onToggleUpdatedBucket,
  onShowMoreUpdatedRows,
  onShowLessUpdatedRows,
  onArchiveUpdatedItem,
  onMarkUpdatedItemUnread,
  onRenameUpdatedItem,
  onSetUpdatedItemParentConversation,
  onToggleUpdatedItemPinned,
  onSnoozeUpdatedItem,
  onSettleUpdatedItem,
  onMoveUpdatedItemToFocus,
  onDropFocusItem,
  statusNow,
  onCopyUpdatedItemUrl,
  onShareUpdatedItemWithTeam,
  onOpenUpdatedItemPullRequest,
  getUpdatedItemHref,
  labels,
  onWorkspaceSelected,
  onCreateWorkspaceClicked,
  onInviteClicked,
  onLinkRepoClicked,
  onHomeClicked,
  onBotClicked,
  onArchiveClicked,
  onAnnualReviewClicked,
  onSchedulesClicked,
  onTodayClicked,
  onPullRequestsClicked,
  hiddenNavItems,
  onHideNavItem,
  onCustomizeSidebarNav,
  onSettingsClicked,
  onSettingsIntent,
  settingsIcon,
  onDocsClicked,
  onGithubClicked,
  onJoinCommunityClicked,
  onFeedbackClicked,
  onBugReportClicked,
  onWidthChange,
  collapsed = false,
  onRequestCollapse,
  overlay = false,
  rail,
}: LoroSidebarProps) {
  const schedulesAllowed = useWorkspaceFeature('schedules');
  const isMobile = useIsMobile();
  const helpButtonRef = useRef<HTMLButtonElement>(null);
  const isElectronFullscreen = useElectronFullscreen();
  const macTrafficLightRowPadStyle = useMacTrafficLightRowPadStyle({ includeDesktopWeb: true });
  const windowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle();
  const { t } = useTranslation();
  const store = useStore();
  const scrollViewportRef = useRef<HTMLDivElement>(null);
  useSessionDragAutoScroll(scrollViewportRef);
  useLayoutEffect(() => {
    const viewport = scrollViewportRef.current;
    if (!viewport || !scrollStateKey) return undefined;
    viewport.scrollTop = store.get(sidebarScrollTopByWorkspaceAtom)[scrollStateKey] ?? 0;
    return () => {
      const previous = store.get(sidebarScrollTopByWorkspaceAtom);
      store.set(sidebarScrollTopByWorkspaceAtom, {
        ...previous,
        [scrollStateKey]: viewport.scrollTop,
      });
    };
  }, [collapsed, scrollStateKey, store]);
  const newChatBinding = useCommandBinding('session.new');
  const searchBinding = useCommandBinding('palette.toggle');
  const todayBinding = useCommandBinding('today.open');
  const prsBinding = useCommandBinding('prs.open');
  const hiddenNavSet = useMemo(() => new Set(hiddenNavItems ?? []), [hiddenNavItems]);
  const wrapNavItem = (
    itemKey: CustomizableSidebarNavItem | null,
    button: ReactNode
  ): ReactNode => {
    const canHide = itemKey !== null && Boolean(onHideNavItem);
    const canCustomize = Boolean(onCustomizeSidebarNav);
    if (isMobile || (!canHide && !canCustomize)) return button;
    return (
      <ContextMenu.Root>
        <ContextMenu.Trigger>{button}</ContextMenu.Trigger>
        <ContextMenu.Content>
          {canHide && itemKey && onHideNavItem ? (
            <ContextMenu.Item icon={EyeOff} onClick={() => onHideNavItem(itemKey)}>
              {t('sidebar.nav.hideFromSidebar', 'Hide from sidebar')}
            </ContextMenu.Item>
          ) : null}
          {canHide && canCustomize ? <ContextMenu.Separator /> : null}
          {canCustomize && onCustomizeSidebarNav ? (
            <ContextMenu.Item icon={SlidersHorizontal} onClick={onCustomizeSidebarNav}>
              {t('sidebar.nav.customizeSidebar', 'Customize sidebar…')}
            </ContextMenu.Item>
          ) : null}
        </ContextMenu.Content>
      </ContextMenu.Root>
    );
  };
  const toolbar = useContext(RailHeaderContext);
  const showSidebar = useSetAtom(showNavigationSidebarAtom);
  const { canGoBack } = useNavigationAvailability();
  const mergedFilterLabels = useMemo(
    () => ({ ...defaultLabels.filter, ...(labels?.filter ?? {}) }),
    [labels?.filter]
  );
  const mergedUpdatedLabels = useMemo(
    () => ({ ...defaultLabels.updated, ...(labels?.updated ?? {}) }),
    [labels?.updated]
  );
  const mergedLabels: LoroSidebarLabels = {
    ...defaultLabels,
    ...labels,
    filter: mergedFilterLabels,
    updated: mergedUpdatedLabels,
  };
  const localNow = useStableNow();
  const now = statusNow ?? localNow;
  const mobileResize = minWidth === undefined && isMobileSidebarDevice();
  const resolvedMinWidth = Math.max(
    160,
    minWidth ?? (mobileResize ? BOOT_SHELL_SIDEBAR_WIDTH.mobileMin : MIN_DESKTOP_SIDEBAR_WIDTH)
  );
  const resolvedMaxWidth = useMemo(
    () => Math.max(resolvedMinWidth + 40, maxWidth),
    [resolvedMinWidth, maxWidth]
  );
  const resolvedDefaultWidth = defaultWidth ?? getDefaultSidebarWidth(Boolean(rail));
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    clamp(resolvedDefaultWidth, resolvedMinWidth, resolvedMaxWidth)
  );
  const [isResizing, setIsResizing] = useState(false);
  const resizeStateRef = useRef({ pointerId: -1, startX: 0, startWidth: 0 });
  const sidebarContentId = useId();
  const canResize = !isMobile && !overlay;

  useEffect(() => {
    setSidebarWidth(clamp(resolvedDefaultWidth, resolvedMinWidth, resolvedMaxWidth));
  }, [resolvedDefaultWidth, resolvedMinWidth, resolvedMaxWidth]);

  useEffect(() => {
    if (canResize) return;
    resizeStateRef.current.pointerId = -1;
    setIsResizing(false);
  }, [canResize]);

  const changeSidebarWidth = useCallback(
    (width: number) => {
      const nextWidth = clamp(width, resolvedMinWidth, resolvedMaxWidth);
      setSidebarWidth(nextWidth);
      onWidthChange?.(nextWidth);
    },
    [resolvedMinWidth, resolvedMaxWidth, onWidthChange]
  );

  const handleResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!event.isPrimary || event.button !== 0 || resizeStateRef.current.pointerId !== -1) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      resizeStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: sidebarWidth,
      };
      setIsResizing(true);
    },
    [sidebarWidth]
  );

  const handleResizeEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizeStateRef.current.pointerId !== event.pointerId) return;
    resizeStateRef.current.pointerId = -1;
    setIsResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  const handleResizeMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const { pointerId, startX, startWidth } = resizeStateRef.current;
      if (pointerId !== event.pointerId) return;
      const rawWidth = startWidth + (event.clientX - startX);
      if (
        onRequestCollapse &&
        (!mobileResize || event.pointerType !== 'touch') &&
        rawWidth < COLLAPSE_DRAG_THRESHOLD
      ) {
        handleResizeEnd(event);
        onRequestCollapse();
        return;
      }
      changeSidebarWidth(rawWidth);
    },
    [changeSidebarWidth, mobileResize, handleResizeEnd, onRequestCollapse]
  );

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const nextWidth =
      event.key === 'ArrowLeft'
        ? sidebarWidth - KEYBOARD_RESIZE_STEP
        : event.key === 'ArrowRight'
          ? sidebarWidth + KEYBOARD_RESIZE_STEP
          : event.key === 'Home'
            ? resolvedMinWidth
            : event.key === 'End'
              ? resolvedMaxWidth
              : null;
    if (nextWidth === null) return;
    event.preventDefault();
    changeSidebarWidth(nextWidth);
  };
  const fallbackChatSessions: SessionListRow[] = chats.map((chat) => ({
    sessionId: chat.id,
    title: chat.title,
    repoFullName: null,
    branchName: '',
    prUrl: null,
    latestMessageAt: ageLabelToDate(chat.ageLabel, now),
    addedLines: 0,
    deletedLines: 0,
    isWorking: false,
    hasUnreadMessages: Boolean(chat.isUnread),
    isOffline: false,
    isWaitingPermission: false,
  }));
  const resolvedChatsSessionListProps: SessionListProps | null = fallbackChatSessions.length
    ? { sessions: fallbackChatSessions, repos: [] }
    : null;
  const sessionListClassName = sessionListProps?.className;
  const chatsSessionListClassName = resolvedChatsSessionListProps?.className;
  const resolvedPinnedSections = useMemo<SidebarPinnedSection[]>(
    () => pinnedSections ?? [{ id: null, name: '', items: pinnedItems ?? [] }],
    [pinnedItems, pinnedSections]
  );
  const [createSectionMoveItemId, setCreateSectionMoveItemId] = useState<string | null>(null);
  const hiddenPinSectionKeysRef = useLatestRef(hiddenPinSectionKeys);
  const userSectionHeadsKey = resolvedPinnedSections
    .filter((section) => section.id !== null)
    .map((section) => `${section.id}\u0000${section.name}`)
    .join('\u0001');
  const userSectionHeads = useMemo(
    () =>
      userSectionHeadsKey
        ? userSectionHeadsKey.split('\u0001').map((entry) => {
            const sep = entry.indexOf('\u0000');
            return { id: entry.slice(0, sep), name: entry.slice(sep + 1) };
          })
        : [],
    [userSectionHeadsKey]
  );
  const onDropPinnedItem = pinSectionActions?.onDropItem;
  const moveToSectionFromRow = useCallback(
    (itemId: string, sectionId: string | null) => {
      const key = pinSectionKey(sectionId);
      if (hiddenPinSectionKeysRef.current?.[key]) onSetPinSectionHidden?.(key, false);
      onDropPinnedItem?.(itemId, sectionId, 0);
    },
    [hiddenPinSectionKeysRef, onDropPinnedItem, onSetPinSectionHidden]
  );
  const openCreateSectionForRow = useCallback((itemId: string) => {
    setCreateSectionMoveItemId(itemId);
  }, []);
  const unpinnedPinSectionMenu = useMemo<SidebarPinSectionMenu | undefined>(() => {
    if (!onDropPinnedItem) return undefined;
    return {
      sections: [{ id: null, name: mergedLabels.pinned }, ...userSectionHeads],
      currentSectionId: undefined,
      onMove: moveToSectionFromRow,
      onCreate: openCreateSectionForRow,
      labels: {
        moveToSection: t('sidebar.pinSections.moveToSection', 'Move to Section'),
        newSection: t('sidebar.pinSections.newSection', 'New Section…'),
      },
    };
  }, [
    mergedLabels.pinned,
    moveToSectionFromRow,
    onDropPinnedItem,
    openCreateSectionForRow,
    t,
    userSectionHeads,
  ]);
  const pinnedListProps = useMemo(
    () => ({
      now,
      isMobile,
      showProjectContext: organizeMode !== 'workspace' && showUpdatedProjectNames,
      selectedItemId: updatedSelectedItemId ?? null,
      onSelectItem: onSelectUpdatedItem,
      onMarkSectionRead,
      onArchiveItem: onArchiveUpdatedItem,
      onMarkItemUnread: onMarkUpdatedItemUnread,
      onRenameItem: onRenameUpdatedItem,
      onSetItemParentConversation: onSetUpdatedItemParentConversation,
      onTogglePinItem: onToggleUpdatedItemPinned,
      onMoveItemToFocus: onMoveUpdatedItemToFocus,
      onSnoozeItem: onSnoozeUpdatedItem,
      onCopyItemUrl: onCopyUpdatedItemUrl,
      onShareItemWithTeam: onShareUpdatedItemWithTeam,
      onOpenPullRequest: onOpenUpdatedItemPullRequest,
      getItemHref: getUpdatedItemHref,
    }),
    [
      now,
      isMobile,
      organizeMode,
      showUpdatedProjectNames,
      updatedSelectedItemId,
      onSelectUpdatedItem,
      onMarkSectionRead,
      onArchiveUpdatedItem,
      onMarkUpdatedItemUnread,
      onRenameUpdatedItem,
      onSetUpdatedItemParentConversation,
      onToggleUpdatedItemPinned,
      onMoveUpdatedItemToFocus,
      onSnoozeUpdatedItem,
      onCopyUpdatedItemUrl,
      onShareUpdatedItemWithTeam,
      onOpenUpdatedItemPullRequest,
      getUpdatedItemHref,
    ]
  );
  if (!isMobile && collapsed) {
    return null;
  }

  // The filter trigger is a normal in-flow action on whichever section header
  // is first — the row's items-center keeps it aligned, so no overlay or
  // placeholder. The caller supplies the element with lifted open state so
  // remounting the one instance at a new slot keeps an open popover open; the
  // local fallback covers direct uses (e.g. stories) that do not pass one.
  const sectionHeaderFilterAction = !isMobile
    ? (desktopFilterAction ?? (
        <SidebarFilterMenu
          organize={organizeMode}
          scope={chatScope}
          onOrganizeChange={onOrganizeModeChange}
          onScopeChange={onChatScopeChange}
          showUpdatedProjectNames={showUpdatedProjectNames}
          onShowUpdatedProjectNamesChange={onShowUpdatedProjectNamesChange}
          showBranchNames={showBranchNames}
          onShowBranchNamesChange={onShowBranchNamesChange}
          hideEmptyProjects={hideEmptyProjects}
          onHideEmptyProjectsChange={onHideEmptyProjectsChange}
          onMarkAllRead={onMarkAllRead}
          hasUnreadItems={hasUnreadItems}
          labels={mergedLabels.filter}
          side="right"
          align="start"
          triggerSize="mini"
        />
      ))
    : null;
  // An empty user section still renders: it is where conversations get dragged to.
  const hasPinnedItems = resolvedPinnedSections.some(
    (section) => section.id !== null || section.items.length > 0
  );
  const isWorkspaceEmpty =
    organizeMode === 'workspace' &&
    !topContent &&
    !hasPinnedItems &&
    !afterSessionListContent &&
    !statusTiers?.later.length &&
    !statusTiers?.settled.length &&
    !sessionListProps?.isLoading;
  const chatScopeIsFiltered = chatScope === 'my' || chatScopeNarrowed;
  const workspaceEmptyState = isWorkspaceEmpty ? (
    <div {...stylex.props(shellStyles.emptyState)} data-sidebar-empty-state={chatScope}>
      <div {...stylex.props(shellStyles.emptyMark)}>
        {chatScopeIsFiltered ? (
          <ListFilter
            {...stylex.props(shellStyles.emptyMarkGlyph)}
            strokeWidth={1.8}
            aria-hidden="true"
          />
        ) : (
          <ClipboardList
            {...stylex.props(shellStyles.emptyMarkGlyph)}
            strokeWidth={1.8}
            aria-hidden="true"
          />
        )}
      </div>
      <p className={cn(SIDEBAR_CONTROL_TEXT_CLASS, stylex.props(shellStyles.emptyTitle).className)}>
        {chatScopeIsFiltered ? mergedLabels.filter.emptyMyTasks : mergedLabels.filter.emptyAllTasks}
      </p>
      <p
        className={cn(
          SIDEBAR_HELPER_TEXT_CLASS,
          stylex.props(shellStyles.emptyDescription).className
        )}
      >
        {chatScopeIsFiltered
          ? mergedLabels.filter.emptyMyTasksHint
          : mergedLabels.filter.emptyAllTasksHint}
      </p>
      {chatScopeIsFiltered && (onClearNarrowedFilters || onChatScopeChange) ? (
        <Button
          type="button"
          variant="secondary"
          size="small"
          height="calc(var(--spacing) * 7)"
          fontWeight="var(--font-weight-medium)"
          xstyle={shellStyles.recovery}
          className={SIDEBAR_HELPER_TEXT_CLASS}
          onClick={() => {
            if (onClearNarrowedFilters) onClearNarrowedFilters();
            else onChatScopeChange?.('team');
          }}
        >
          <Users
            {...stylex.props(shellStyles.glyph14Spaced)}
            strokeWidth={1.8}
            aria-hidden="true"
          />
          {mergedLabels.filter.showAllTasksAction}
        </Button>
      ) : null}
    </div>
  ) : undefined;
  const workspaceIdentityStatus: WorkspaceIdentityStatus | null =
    connectionUiState && connectionUiState !== 'online'
      ? connectionUiState
      : workspaceSyncing
        ? 'syncing'
        : null;
  const currentWorkspaceEncrypted = workspaces.some(
    (ws) => ws.id === currentWorkspaceId && ws.encrypted
  );
  const workspaceIdentity = (
    <>
      <WorkspaceAvatar
        workspace={{
          name: workspaceName,
          logo: workspaces.find((ws) => ws.id === currentWorkspaceId)?.logo,
        }}
        size="small"
      />
      <span {...stylex.props(shellStyles.identityRow)}>
        <span {...stylex.props(shellStyles.identityName)}>{workspaceName}</span>
        {currentWorkspaceEncrypted ? <EncryptedWorkspaceMark /> : null}
        {workspaceIdentityStatus ? (
          <ConnectionPill
            state={workspaceIdentityStatus}
            labels={mergedLabels}
            offlineDetail={offlineDetail}
          />
        ) : null}
      </span>
    </>
  );
  // Desktop: laid out like a navigation row: the avatar in a 16px icon column (h-5
  // slot, as `NavButton`), then the name in the row's regular weight.
  const desktopWorkspaceIdentity = (
    <>
      <span {...stylex.props(shellStyles.identityIconSlot)}>
        <WorkspaceAvatar
          workspace={{
            name: workspaceName,
            logo: workspaces.find((ws) => ws.id === currentWorkspaceId)?.logo,
          }}
          className={stylex.props(shellStyles.switcherAvatar).className}
        />
      </span>
      <span {...stylex.props(shellStyles.identityRow)}>
        <span {...stylex.props(shellStyles.identityName)}>{workspaceName}</span>
        {currentWorkspaceEncrypted ? <EncryptedWorkspaceMark /> : null}
        {workspaceIdentityStatus ? (
          <ConnectionPill
            state={workspaceIdentityStatus}
            labels={mergedLabels}
            offlineDetail={offlineDetail}
          />
        ) : null}
      </span>
    </>
  );
  const desktopWorkspaceRowClassName = (interactive: boolean) =>
    cn(
      SIDEBAR_ROW_TEXT_CLASS,
      stylex.props(
        sidebarSurface.row,
        sidebarSurface.footerRow,
        interactive && sidebarSurface.hover
      ).className,
      stylex.props(shellStyles.desktopIdentity).className,
      interactive && stylex.props(shellStyles.focusRing).className
    );
  const windowDrag = isElectron && !isElectronFullscreen;
  const mobileWorkspaceIdentityClassName = cn(
    SIDEBAR_CONTROL_TEXT_CLASS,
    stylex.props(
      shellStyles.identityMobile,
      workspaceSwitcherEnabled && shellStyles.identityMobileHover
    ).className
  );
  const getPlanLabel = (planTier: LoroSidebarWorkspace['planTier']) =>
    planTier === 'enterprise'
      ? mergedLabels.planEnterprise
      : planTier === 'plus'
        ? mergedLabels.planPlus
        : mergedLabels.planFree;
  const newWindowHint = t('workspace.openInNewWindowHint', {
    key: isMacOSElectronRenderer() ? '⌘' : 'Ctrl',
  });
  const renderHelpMenuItems = () => (
    <>
      <Menu.Item icon={BookOpen} onClick={() => onDocsClicked?.()}>
        {mergedLabels.docs}
      </Menu.Item>
      <Menu.Item icon={Github} onClick={() => onGithubClicked?.()}>
        {t('sidebar.github', 'GitHub')}
      </Menu.Item>
      <Menu.Item icon={Users} onClick={() => onJoinCommunityClicked?.()}>
        {mergedLabels.joinCommunity}
      </Menu.Item>
      <Menu.Item icon={MessageSquareMore} onClick={() => onFeedbackClicked?.()}>
        {mergedLabels.feedback}
      </Menu.Item>
      <Menu.Item icon={Bug} onClick={() => onBugReportClicked?.()}>
        {mergedLabels.bugReport}
      </Menu.Item>
      {onAnnualReviewClicked ? (
        <Menu.Item
          icon={Droplet}
          onClick={() => onAnnualReviewClicked(helpButtonRef.current ?? undefined)}
        >
          {t('annualReview.entry', 'Since you came')}
        </Menu.Item>
      ) : null}
    </>
  );

  const renderWorkspaceMenuItems = ({
    includeArchiveAndSettings = false,
  }: { includeArchiveAndSettings?: boolean } = {}) => (
    <>
      <Menu.GroupLabel
        className={cn(
          SIDEBAR_HELPER_TEXT_CLASS,
          stylex.props(shellStyles.groupLabelType).className
        )}
      >
        {userEmail ||
          (workspaceSwitcherEnabled ? workspaceName : t('localWorkspace.menu.thisComputer'))}
      </Menu.GroupLabel>
      <Menu.Separator />

      {workspaceSwitcherEnabled ? (
        <>
          {workspaces.length > 0 ? (
            <>
              <Menu.GroupLabel
                className={cn(
                  SIDEBAR_HELPER_TEXT_CLASS,
                  stylex.props(shellStyles.switcherMenuHeading).className
                )}
              >
                {mergedLabels.switchWorkspace}
              </Menu.GroupLabel>
              <Menu.RadioGroup
                value={currentWorkspaceId}
                onValueChange={(value) => {
                  if (value !== currentWorkspaceId) onWorkspaceSelected?.(value);
                }}
              >
                {/* Local provider: hosts may render the sidebar without a root one. */}
                <Tooltip.Provider delay={400}>
                  {workspaces.map((ws) => {
                    const workspaceSlug = ws.slug;
                    const desktop = isElectronRenderer();
                    const supportsNewWindow = desktop && !!workspaceSlug;
                    const workspaceHref =
                      !desktop && workspaceSlug
                        ? `/${encodeURIComponent(workspaceSlug)}/chat`
                        : undefined;
                    const name = (
                      <span {...stylex.props(themeStyles.row2)}>
                        <span {...stylex.props(themeStyles.layout)}>{ws.name}</span>
                        {ws.encrypted ? <EncryptedWorkspaceMark /> : null}
                      </span>
                    );
                    // The avatar carries identity, so the check moves to the
                    // row's trailing edge. ps-2/pe-8 replace the ps-8 selection
                    // indent: the 20px avatar and the action rows' 20px icon
                    // boxes share one leading column, and gap-1.5 lands every
                    // label on the same text column.
                    const row = (
                      <Menu.RadioItem
                        key={ws.id}
                        value={ws.id}
                        indicator="check"
                        indicatorSide="end"
                        // Resolve the radio item in the dropdown's context before
                        // introducing the separate right-click menu in its render.
                        render={
                          supportsNewWindow ? (
                            (props) => (
                              <ContextMenu.Root>
                                <ContextMenu.Trigger render={<div {...props} />} />
                                <ContextMenu.Content>
                                  <ContextMenu.Item
                                    icon={AppWindow}
                                    onClick={() => {
                                      openDesktopWindow(undefined, workspaceSlug, 'context_menu');
                                    }}
                                  >
                                    {t('workspace.openInNewWindow')}
                                  </ContextMenu.Item>
                                  {ws.onRemove ? (
                                    <ContextMenu.Item icon={ListX} onClick={ws.onRemove}>
                                      {t('localWorkspace.menu.remove')}
                                    </ContextMenu.Item>
                                  ) : null}
                                </ContextMenu.Content>
                              </ContextMenu.Root>
                            )
                          ) : workspaceHref ? (
                            <a href={workspaceHref} />
                          ) : undefined
                        }
                        icon={
                          <WorkspaceAvatar
                            workspace={{ name: ws.name, logo: ws.logo }}
                            className={stylex.props(shellStyles.switcherMenuAvatar).className}
                          />
                        }
                        xstyle={[shellStyles.switcherMenuChoice, shellStyles.switcherGap]}
                        onClickCapture={(event) => {
                          if (workspaceHref) {
                            if (
                              event.button !== 0 ||
                              event.metaKey ||
                              event.ctrlKey ||
                              event.shiftKey ||
                              event.altKey
                            ) {
                              // Preserve native link actions without selecting in this page.
                              event.stopPropagation();
                            } else {
                              event.preventDefault();
                            }
                            return;
                          }
                          if (!workspaceSlug || !isNewWindowClick(event)) return;
                          if (openDesktopWindow(undefined, workspaceSlug, 'modifier_click')) {
                            event.preventDefault();
                            event.stopPropagation();
                          }
                        }}
                        endContent={
                          ws.note ? (
                            <span
                              className={cn(
                                SIDEBAR_CAPTION_TEXT_CLASS,
                                stylex.props(shellStyles.switcherMeta).className,
                                stylex.props(shellStyles.clipped).className
                              )}
                            >
                              {ws.note}
                            </span>
                          ) : ws.id === currentWorkspaceId ? (
                            // The checked row is the current workspace — it
                            // carries the richer plan/members line that used to
                            // need a separate header card.
                            <span
                              className={cn(
                                SIDEBAR_CAPTION_TEXT_CLASS,
                                stylex.props(
                                  shellStyles.switcherMeta,
                                  shellStyles.clipped,
                                  shellStyles.switcherPlan
                                ).className
                              )}
                            >
                              {typeof ws.memberCount === 'number'
                                ? t('workspace.switcher.planAndMembers', {
                                    plan: getPlanLabel(ws.planTier),
                                    count: ws.memberCount,
                                  })
                                : t('workspace.switcher.plan', {
                                    plan: getPlanLabel(ws.planTier),
                                  })}
                            </span>
                          ) : ws.planTier ? (
                            <Badge>
                              {ws.planTier === 'enterprise'
                                ? mergedLabels.planEnterprise
                                : mergedLabels.planPlus}
                            </Badge>
                          ) : null
                        }
                      >
                        {ws.detail ? (
                          <span {...stylex.props(shellStyles.switcherLines)}>
                            {name}
                            <span
                              className={cn(
                                SIDEBAR_CAPTION_TEXT_CLASS,
                                stylex.props(shellStyles.clipped, shellStyles.switcherDetail)
                                  .className
                              )}
                            >
                              {ws.detail}
                            </span>
                          </span>
                        ) : (
                          name
                        )}
                      </Menu.RadioItem>
                    );

                    if (!supportsNewWindow || ws.id === currentWorkspaceId) return row;

                    return (
                      <Tooltip.Root key={ws.id}>
                        <Tooltip.Trigger render={row} />
                        <Tooltip.Content side="right" sideOffset={8}>
                          {newWindowHint}
                        </Tooltip.Content>
                      </Tooltip.Root>
                    );
                  })}
                </Tooltip.Provider>
              </Menu.RadioGroup>
              <Menu.Separator />
            </>
          ) : null}

          {/* Icon boxes match the radio rows' avatars, so both row kinds
              share one leading column and one text column. */}
          {workspaceMenuItems}
          <Menu.Item
            xstyle={shellStyles.switcherGap}
            icon={Plus}
            onClick={() => onCreateWorkspaceClicked?.()}
          >
            {mergedLabels.createWorkspace}
          </Menu.Item>
          {workspaceCloudActionsEnabled ? (
            <>
              {onInviteClicked ? (
                <Menu.Item
                  xstyle={shellStyles.switcherGap}
                  icon={Users}
                  onClick={() => onInviteClicked()}
                >
                  {mergedLabels.inviteMembers}
                </Menu.Item>
              ) : null}
              <Menu.Item
                xstyle={shellStyles.switcherGap}
                icon={Link2}
                onClick={() => onLinkRepoClicked?.()}
              >
                {mergedLabels.connectGithubRepo}
              </Menu.Item>
            </>
          ) : null}
        </>
      ) : includeArchiveAndSettings ? (
        <>
          <Menu.GroupLabel className={stylex.props(shellStyles.switcherMenuHeading).className}>
            {workspaceName}
            {userEmail ? <> · {t('localWorkspace.menu.thisComputer')}</> : null}
          </Menu.GroupLabel>
          <Menu.Separator />
        </>
      ) : null}

      {includeArchiveAndSettings ? (
        <>
          {workspaceSwitcherEnabled ? <Menu.Separator /> : null}
          <Menu.Item
            xstyle={shellStyles.switcherGap}
            icon={Archive}
            data-rail-workspace-archive=""
            onPointerEnter={preloadArchiveRoute}
            onFocus={preloadArchiveRoute}
            onClick={() => onArchiveClicked?.()}
          >
            {t('archive.title', 'Archive')}
          </Menu.Item>
          <Menu.Item
            xstyle={shellStyles.switcherGap}
            icon={
              settingsIcon ? (
                <span {...stylex.props(shellStyles.glyphBox16)}>{settingsIcon}</span>
              ) : (
                Settings
              )
            }
            data-rail-workspace-settings=""
            onPointerEnter={onSettingsIntent}
            onFocus={onSettingsIntent}
            onClick={() => onSettingsClicked?.()}
          >
            {t('settings.title', 'Settings')}
          </Menu.Item>
        </>
      ) : null}
    </>
  );

  const renderWorkspaceControl = (menuSide: 'top' | 'bottom') =>
    workspaceSwitcherEnabled ? (
      <Menu.Root modal={!isMobile}>
        <div {...stylex.props(shellStyles.identityBox)}>
          <Menu.Trigger
            render={
              isMobile ? (
                <button
                  type="button"
                  className={cn(
                    mobileWorkspaceIdentityClassName,
                    windowDrag && WINDOW_DRAG_EXEMPT_CLASS
                  )}
                  data-testid={workspaceSyncing ? undefined : 'workspace-ready'}
                  data-workspace-switcher-trigger
                  data-workspace-syncing={workspaceSyncing ? 'true' : 'false'}
                  aria-busy={workspaceSyncing || undefined}
                >
                  {workspaceIdentity}
                </button>
              ) : (
                <button
                  type="button"
                  className={cn(
                    desktopWorkspaceRowClassName(true),
                    windowDrag && WINDOW_DRAG_EXEMPT_CLASS
                  )}
                  data-testid={workspaceSyncing ? undefined : 'workspace-ready'}
                  data-workspace-switcher-trigger
                  data-workspace-syncing={workspaceSyncing ? 'true' : 'false'}
                  aria-busy={workspaceSyncing || undefined}
                >
                  {desktopWorkspaceIdentity}
                </button>
              )
            }
          />
        </div>
        <Menu.Content align="start" side={menuSide} {...stylex.props(shellStyles.switcherMenu)}>
          {renderWorkspaceMenuItems()}
        </Menu.Content>
      </Menu.Root>
    ) : (
      <div {...stylex.props(shellStyles.identityBox)}>
        <div
          className={
            isMobile ? mobileWorkspaceIdentityClassName : desktopWorkspaceRowClassName(false)
          }
          data-workspace-identity
        >
          {isMobile ? workspaceIdentity : desktopWorkspaceIdentity}
        </div>
      </div>
    );

  const railPages: NavigationRailItem[] = [
    ...(onTodayClicked && !hiddenNavSet.has('today')
      ? [
          {
            id: 'today' as const,
            label: t('today.nav', 'Today'),
            shortcut: todayBinding ? formatKeyBinding(todayBinding) : null,
            onClick: onTodayClicked,
            onPointerEnter: preloadTodayRoute,
            onFocus: preloadTodayRoute,
          },
        ]
      : []),
    ...(onPullRequestsClicked && !hiddenNavSet.has('prs')
      ? [
          {
            id: 'prs' as const,
            label: t('prs.nav', 'Pull Requests'),
            shortcut: prsBinding ? formatKeyBinding(prsBinding) : null,
            onClick: onPullRequestsClicked,
            onPointerEnter: preloadPrsRoute,
            onFocus: preloadPrsRoute,
          },
        ]
      : []),
    ...(onSchedulesClicked && schedulesAllowed && !hiddenNavSet.has('schedules')
      ? [
          {
            id: 'schedules' as const,
            label: mergedLabels.schedules,
            onClick: onSchedulesClicked,
          },
        ]
      : []),
  ].map((page) => ({ ...page, state: activeNav === page.id ? 'current' : undefined }));
  const sectionLabels: Record<NavigationSection, string> = {
    bot: t('bot.nav', 'Bot'),
    session: t('sidebar.rail.sessions', 'Sessions'),
  };
  const sectionState = (section: NavigationSection): NavigationRailItem['state'] =>
    rail?.section === section && rail.sectionIsCurrent ? 'current' : undefined;
  const showsBots = rail?.section === 'bot';
  const currentWorkspaceLogo = workspaces.find((ws) => ws.id === currentWorkspaceId)?.logo;
  const railFooter = rail ? (
    <>
      {!isMobile && footerLeadingAction ? footerLeadingAction : null}
      <NavigationRailButton
        item={{
          id: 'search',
          label: t('common.search', 'Search'),
          shortcut: searchBinding ? formatKeyBinding(searchBinding) : null,
          onClick: () => setCommandPaletteOpen(true),
        }}
      />
      <Menu.Root>
        <Tooltip.Root>
          <Tooltip.Trigger
            delay={300}
            render={
              <Menu.Trigger
                render={
                  <button
                    ref={helpButtonRef}
                    type="button"
                    aria-label={t('menu.help', 'Help')}
                    data-navigation-rail-item="help"
                    {...stylex.props(navigationRailButtonStyles.button)}
                  >
                    <CircleHelp {...stylex.props(shellStyles.railGlyph)} strokeWidth={1.6} />
                  </button>
                }
              />
            }
          />
          <Tooltip.Content side="right" sideOffset={8}>
            {t('menu.help', 'Help')}
          </Tooltip.Content>
        </Tooltip.Root>
        <Menu.Content side="right" align="end" sideOffset={8} minWidth={168}>
          {renderHelpMenuItems()}
        </Menu.Content>
      </Menu.Root>
      <Menu.Root modal={!isMobile}>
        <Tooltip.Root>
          <Tooltip.Trigger
            delay={300}
            render={
              <Menu.Trigger
                render={
                  <button
                    type="button"
                    aria-label={workspaceName}
                    data-testid={workspaceSyncing ? undefined : 'workspace-ready'}
                    data-workspace-switcher-trigger
                    data-navigation-rail-item="workspace"
                    data-workspace-syncing={workspaceSyncing ? 'true' : 'false'}
                    aria-busy={workspaceSyncing || undefined}
                    onPointerEnter={onSettingsIntent}
                    onFocus={onSettingsIntent}
                    {...stylex.props(
                      navigationRailButtonStyles.button,
                      activeNav === 'archive' && shellStyles.railWorkspaceActiveRing
                    )}
                  >
                    <WorkspaceAvatar
                      workspace={{ name: workspaceName, logo: currentWorkspaceLogo }}
                      className={stylex.props(shellStyles.railAvatar).className}
                    />
                    {workspaceIdentityStatus ? (
                      <span
                        aria-hidden="true"
                        {...stylex.props(
                          shellStyles.railStatusDot,
                          workspaceIdentityStatus === 'offline'
                            ? shellStyles.railStatusDotOffline
                            : shellStyles.railStatusDotSyncing
                        )}
                      />
                    ) : null}
                  </button>
                }
              />
            }
          />
          <Tooltip.Content side="right" sideOffset={8}>
            {workspaceName}
          </Tooltip.Content>
        </Tooltip.Root>
        <Menu.Content
          align="end"
          side="right"
          sideOffset={8}
          {...stylex.props(shellStyles.workspaceMenu)}
        >
          {renderWorkspaceMenuItems({ includeArchiveAndSettings: true })}
        </Menu.Content>
      </Menu.Root>
    </>
  ) : null;
  const createMenu =
    rail && (!toolbar || toolbar.mode === 'list') ? (
      <Menu.Root>
        <Menu.Trigger
          render={
            <button
              type="button"
              data-rail-create=""
              aria-label={t('common.create')}
              className={cn(
                stylex.props(sidebarSurface.iconButton, shellStyles.toolbarAction).className,
                WINDOW_DRAG_EXEMPT_CLASS
              )}
            >
              <CirclePlus size={18} strokeWidth={1.65} />
            </button>
          }
        />
        <Menu.Content side="bottom" align="start" sideOffset={4} minWidth={204}>
          {workspaceCloudActionsEnabled && onInviteClicked ? (
            <Menu.Item icon={UserPlus} onClick={onInviteClicked}>
              {mergedLabels.inviteMembers}
            </Menu.Item>
          ) : null}
          <Menu.Item
            icon={SquarePen}
            onClick={onHomeClicked}
            endContent={newChatBinding ? <Kbd>{formatKeyBinding(newChatBinding)}</Kbd> : undefined}
          >
            {t('sidebar.home', 'New chat')}
          </Menu.Item>
          {rail.onConnectFolder || rail.onConnectGithub ? <Menu.Separator /> : null}
          {rail.onConnectFolder ? (
            <Menu.Item icon={FolderPlus} onClick={rail.onConnectFolder}>
              {t('sidebar.rail.connectFolder')}
            </Menu.Item>
          ) : null}
          {rail.onConnectGithub ? (
            <Menu.Item icon={Github} onClick={rail.onConnectGithub}>
              {t('onboarding.projects.connectGitHubTitle')}
            </Menu.Item>
          ) : null}
          <Menu.Separator />
          <Menu.Item icon={<LodyBotIcon size={16} />} onClick={rail.onCreateBot}>
            {t('bot.specialist.createBtn')}
          </Menu.Item>
          <Menu.Item icon={Cpu} onClick={rail.onAddProvider}>
            {t('sidebar.rail.addProvider')}
          </Menu.Item>
        </Menu.Content>
      </Menu.Root>
    ) : null;
  const railToolbar = rail ? (
    <div
      data-rail-toolbar={toolbar?.mode ?? 'list'}
      {...stylex.props(shellStyles.railToolbar, RAIL_HEADER_STYLE)}
      style={{
        width: toolbar
          ? toolbar.mode === 'list' && !toolbar.todayFirst
            ? sidebarWidth
            : undefined
          : '100%',
      }}
    >
      <HistoryButtons
        rail
        onToggleSidebar={
          toolbar?.mode === 'page'
            ? undefined
            : toolbar?.mode === 'collapsed'
              ? showSidebar
              : onRequestCollapse
        }
        className={cn(stylex.props(shellStyles.toolbarAction).className, WINDOW_DRAG_EXEMPT_CLASS)}
      />
      {createMenu}
    </div>
  ) : null;

  const shellProps = stylex.props(shellStyles.shell, xstyle);
  return (
    <>
      {toolbar && railToolbar ? createPortal(railToolbar, toolbar.host) : null}
      {rail
        ? createPortal(
            <NavigationRail
              windowControlsInset={isElectronMacOS}
              sections={[
                {
                  id: 'bot',
                  label: sectionLabels.bot,
                  state: sectionState('bot'),
                  badge: rail.botBadge,
                  onClick: () => rail.onSectionClicked('bot'),
                },
                {
                  id: 'session',
                  label: sectionLabels.session,
                  state: sectionState('session'),
                  onClick: () => rail.onSectionClicked('session'),
                },
              ]}
              pages={railPages}
              footer={railFooter}
              wrapPage={(id, button) => wrapNavItem(id as CustomizableSidebarNavItem, button)}
            />,
            rail.container
          )
        : null}
      <div
        // No overflow-hidden here: the resize sash extends past the right border
        // so its hit area straddles the edge; the inner content div clips instead.
        data-rail-list={rail ? rail.section : undefined}
        aria-label={rail ? sectionLabels[rail.section] : undefined}
        className={cn(shellProps.className, className)}
        onKeyDown={
          !isMobile && !showsBots && onFilterShortcut
            ? (event) => {
                if (event.key !== 'f' && event.key !== 'F') return;
                if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
                const target = event.target as HTMLElement;
                if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
                event.preventDefault();
                onFilterShortcut();
              }
            : undefined
        }
        style={
          canResize
            ? {
                ...shellProps.style,
                width: sidebarWidth,
                minWidth: resolvedMinWidth,
                maxWidth: resolvedMaxWidth,
              }
            : shellProps.style
        }
      >
        {canResize && (
          <div
            data-sidebar-resize-handle
            {...(mobileResize && {
              role: 'separator',
              tabIndex: 0,
              'aria-label': t('sidebar.resize', 'Resize navigation sidebar'),
              'aria-orientation': 'vertical' as const,
              'aria-controls': sidebarContentId,
              'aria-valuemin': resolvedMinWidth,
              'aria-valuemax': resolvedMaxWidth,
              'aria-valuenow': Math.round(sidebarWidth),
              onKeyDown: handleResizeKeyDown,
            })}
            {...stylex.props(resizeStyles.handle, isResizing && resizeStyles.dragging)}
            onPointerDown={handleResizeStart}
            onPointerMove={handleResizeMove}
            onPointerUp={handleResizeEnd}
            onPointerCancel={handleResizeEnd}
            onLostPointerCapture={handleResizeEnd}
          >
            <div aria-hidden="true" {...stylex.props(resizeStyles.feedback)} />
            {mobileResize && (
              <div aria-hidden="true" {...stylex.props(resizeStyles.touchTarget)}>
                <div {...stylex.props(resizeStyles.touchGrip)} />
              </div>
            )}
          </div>
        )}

        <div id={mobileResize ? sidebarContentId : undefined} {...stylex.props(shellStyles.column)}>
          <div
            {...stylex.props(
              shellStyles.header,
              isMobile
                ? shellStyles.headerMobile
                : rail
                  ? shellStyles.headerDesktopRail
                  : shellStyles.headerDesktop,
              !isMobile && macTrafficLightRowPadStyle,
              !isMobile && windowsCaptionRowPadStyle,
              rail && !overlay && RAIL_HEADER_STYLE,
              windowDrag && WINDOW_DRAG_HEADER_STYLE,
              toolbar?.todayFirst && shellStyles.headerHidden
            )}
          >
            {isMobile ? (
              <div {...stylex.props(footerStyles.workspace)}>
                {renderWorkspaceControl('bottom')}
                <AuthRecoveryEntrySlot />
              </div>
            ) : rail ? (
              toolbar ? null : (
                railToolbar
              )
            ) : isElectron ? (
              <span {...stylex.props(shellStyles.flexFill)} />
            ) : (
              <span
                aria-label="Lody"
                {...stylex.props(shellStyles.wordmark)}
                style={{ fontFamily: 'var(--font-wordmark)' }}
              >
                Lody
              </span>
            )}
            {!isMobile && !rail ? (
              <SidebarHistoryControls
                onToggleSidebar={onRequestCollapse}
                className={cn(
                  stylex.props(shellStyles.headerActions).className,
                  windowDrag && WINDOW_DRAG_EXEMPT_CLASS
                )}
              />
            ) : null}
          </div>

          {showsBots ? null : (
            <div
              className={cn(
                // `gap-px` keeps navigation rows from painting as one fused block
                // when both are selected-adjacent or hover-highlighted.
                stylex.props(
                  shellStyles.navColumn,
                  isMobile ? shellStyles.navColumnMobile : shellStyles.navColumnDesktop,
                  !isMobile && Boolean(rail) && shellStyles.navColumnRail,
                  !isMobile && Boolean(desktopFilterBar) && shellStyles.navColumnAboveFilter
                ).className
              )}
            >
              {wrapNavItem(
                null,
                <NavButton
                  active={activeNav === 'home'}
                  isMobile={isMobile}
                  label={mergedLabels.home}
                  icon={<MynauiEditOne {...stylex.props(shellStyles.glyph16)} />}
                  onClick={onHomeClicked}
                  shortcut={newChatBinding}
                />
              )}
              {!rail && onBotClicked && !hiddenNavSet.has('bot')
                ? wrapNavItem(
                    'bot',
                    <NavButton
                      active={activeNav === 'bot'}
                      isMobile={isMobile}
                      label={hasBot && botName?.trim() ? botName.trim() : t('bot.nav', 'Bot')}
                      icon={
                        hasBot ? (
                          <BotSidebarAvatar avatarUrl={botAvatarUrl} active={activeNav === 'bot'} />
                        ) : (
                          <LodyBotIcon {...stylex.props(shellStyles.glyph16)} strokeWidth={1.5} />
                        )
                      }
                      badge={botBadge && botBadge > 0 ? botBadge : undefined}
                      onClick={onBotClicked}
                    />
                  )
                : null}
              {!rail && onTodayClicked && !isMobile && !hiddenNavSet.has('today')
                ? wrapNavItem(
                    'today',
                    <NavButton
                      active={activeNav === 'today'}
                      isMobile={isMobile}
                      label={t('today.nav', 'Today')}
                      icon={
                        <CalendarDays {...stylex.props(themeStyles.glyph2)} strokeWidth={1.5} />
                      }
                      onClick={onTodayClicked}
                      onPointerEnter={preloadTodayRoute}
                      onFocus={preloadTodayRoute}
                      shortcut={todayBinding}
                    />
                  )
                : null}
              {!rail && onPullRequestsClicked && !hiddenNavSet.has('prs')
                ? wrapNavItem(
                    'prs',
                    <NavButton
                      active={activeNav === 'prs'}
                      isMobile={isMobile}
                      label={t('prs.nav', 'Pull Requests')}
                      icon={
                        <GitPullRequest {...stylex.props(shellStyles.glyph16)} strokeWidth={1.5} />
                      }
                      onClick={onPullRequestsClicked}
                      onPointerEnter={preloadPrsRoute}
                      onFocus={preloadPrsRoute}
                      shortcut={prsBinding}
                    />
                  )
                : null}
              {!rail && onSchedulesClicked && schedulesAllowed && !hiddenNavSet.has('schedules')
                ? wrapNavItem(
                    'schedules',
                    <NavButton
                      active={activeNav === 'schedules'}
                      isMobile={isMobile}
                      label={mergedLabels.schedules}
                      icon={<ListTodo {...stylex.props(shellStyles.glyph16)} strokeWidth={1.5} />}
                      onClick={onSchedulesClicked}
                    />
                  )
                : null}
              {!rail
                ? wrapNavItem(
                    null,
                    <NavButton
                      active={false}
                      isMobile={isMobile}
                      label={t('common.search', 'Search')}
                      icon={<Search {...stylex.props(shellStyles.glyph16)} strokeWidth={1.5} />}
                      onClick={() => setCommandPaletteOpen(true)}
                      shortcut={searchBinding}
                    />
                  )
                : null}
            </div>
          )}

          {!isMobile && !showsBots ? desktopFilterBar : null}
          <ScrollArea
            viewportRef={scrollViewportRef}
            className={cn(
              stylex.props(
                shellStyles.scrollColumn,
                isMobile
                  ? shellStyles.scrollColumnMobile
                  : showsBots
                    ? shellStyles.railScrollColumn
                    : shellStyles.scrollColumnDesktop
              ).className
            )}
            // The horizontal gutter must live on the *viewport*, not the ScrollArea
            // root. The viewport is the scroll/clip container; with rows at
            // `w-full` and the gutter on the root, the selected row's 1px `outline`
            // (painted outside the box) sits flush against the viewport's clip edge
            // and gets shaved on the left/right — only the sides, since the viewport
            // scrolls vertically. Padding the viewport insets the rows from that clip
            // edge so the highlight outline renders fully. Geometry/scrollbar position
            // are unchanged (the absolutely-positioned scrollbar tracks the root edge).
            viewportClassName={
              stylex.props(isMobile ? shellStyles.viewportMobile : shellStyles.viewportDesktop)
                .className
            }
          >
            <div {...stylex.props(shellStyles.relative)}>
              {rail ? null : specialistBotsSlot}
              {showsBots ? (
                rail?.botList
              ) : (
                <PluginSidebar
                  workspaceId={currentWorkspaceId}
                  activeSessionId={updatedSelectedItemId ?? sessionListProps?.selectedSessionId}
                >
                  {hasPinnedItems ? (
                    <div
                      className={
                        stylex.props(
                          pinnedSectionCollapsed
                            ? shellStyles.pinnedStackCollapsed
                            : shellStyles.pinnedStackOpen
                        ).className
                      }
                    >
                      <SidebarPinnedSections
                        sections={resolvedPinnedSections}
                        defaultLabel={mergedLabels.pinned}
                        defaultCollapsed={pinnedSectionCollapsed}
                        onToggleDefault={onTogglePinnedSection}
                        collapsedSectionIds={collapsedPinSectionIds}
                        hiddenCounts={pinnedHiddenCounts}
                        onToggleSection={onTogglePinSection}
                        hiddenSectionKeys={hiddenPinSectionKeys}
                        onSetSectionHidden={onSetPinSectionHidden}
                        revealedRowsBySection={pinnedRevealedRows}
                        onShowMoreSection={onShowMorePinSection}
                        onShowLessSection={onShowLessPinSection}
                        headerAction={sectionHeaderFilterAction ?? undefined}
                        actions={pinSectionActions}
                        onDropIntoFocus={organizeMode === 'status' ? onDropFocusItem : undefined}
                        onSettleSectionItem={onSettleUpdatedItem}
                        emptyTitle={mergedLabels.updated.emptyTitle}
                        emptyDescription={mergedLabels.updated.emptyDescription}
                        listProps={pinnedListProps}
                      />
                    </div>
                  ) : null}
                  {organizeMode !== 'workspace' ? (
                    // Organize-mode structure and action parity: README.md#sidebar-and-session-rows.
                    statusTiers ||
                    !hasPinnedItems ||
                    updatedIsLoading ||
                    Boolean(updatedItems?.length) ? (
                      <div
                        className={
                          hasPinnedItems
                            ? undefined
                            : stylex.props(shellStyles.pinnedStack).className
                        }
                      >
                        <SidebarUpdatedSessionList
                          items={updatedItems ?? []}
                          now={now}
                          isMobile={isMobile}
                          isLoading={updatedIsLoading}
                          grouping={organizeMode === 'status' ? 'status' : 'recency'}
                          statusTiers={statusTiers}
                          showProjectContext={showUpdatedProjectNames}
                          selectedItemId={updatedSelectedItemId ?? null}
                          labels={mergedLabels.updated}
                          collapsedBuckets={updatedBucketsCollapsed}
                          revealedRowsByBucket={updatedRevealedRows}
                          onSelectItem={onSelectUpdatedItem}
                          onToggleBucket={onToggleUpdatedBucket}
                          onShowMore={onShowMoreUpdatedRows}
                          onShowLess={onShowLessUpdatedRows}
                          onMarkSectionRead={onMarkSectionRead}
                          onArchiveSettled={onArchiveSettled}
                          onArchiveItem={onArchiveUpdatedItem}
                          onMarkItemUnread={onMarkUpdatedItemUnread}
                          onRenameItem={onRenameUpdatedItem}
                          onSetItemParentConversation={onSetUpdatedItemParentConversation}
                          onTogglePinItem={onToggleUpdatedItemPinned}
                          onSnoozeItem={onSnoozeUpdatedItem}
                          onSettleItem={onSettleUpdatedItem}
                          onMoveItemToFocus={onMoveUpdatedItemToFocus}
                          onDropFocusSession={onDropFocusItem}
                          onDropFocusIntoPinSection={pinSectionActions?.onDropItem}
                          pinSectionMenu={unpinnedPinSectionMenu}
                          onCopyItemUrl={onCopyUpdatedItemUrl}
                          onShareItemWithTeam={onShareUpdatedItemWithTeam}
                          onOpenPullRequest={onOpenUpdatedItemPullRequest}
                          getItemHref={getUpdatedItemHref}
                          headerAction={
                            hasPinnedItems ? undefined : (sectionHeaderFilterAction ?? undefined)
                          }
                        />
                      </div>
                    ) : null
                  ) : (
                    <>
                      {/* pb-1 (not pb-3): the Repositories section, header and
                  repo list, renders just below as the sibling SessionList. */}
                      {deviceRequestsBanner}
                      {topContent ? (
                        <div
                          className={
                            stylex.props(
                              hasPinnedItems ? shellStyles.pinnedBottom : shellStyles.pinnedStack
                            ).className
                          }
                        >
                          {topContent}
                        </div>
                      ) : null}
                      {(() => {
                        const hasWorkspaceSessionGroups = Boolean(
                          sessionListProps &&
                          (sessionListProps.sessions.length > 0 ||
                            (sessionListProps.projectGroups?.length ?? 0) > 0 ||
                            sessionListProps.isLoading)
                        );
                        const assignWorkspaceFilterToTail = Boolean(
                          statusTiers &&
                          !topContent &&
                          !hasPinnedItems &&
                          !afterSessionListContent &&
                          !hasWorkspaceSessionGroups
                        );
                        return (
                          <>
                            {sessionListProps ? (
                              <SessionList
                                {...sessionListProps}
                                pinSectionMenu={
                                  sessionListProps.pinSectionMenu ?? unpinnedPinSectionMenu
                                }
                                onMarkSectionRead={onMarkSectionRead}
                                className={sessionListClassName}
                                emptyState={workspaceEmptyState}
                                headerAction={
                                  topContent ||
                                  hasPinnedItems ||
                                  afterSessionListContent ||
                                  assignWorkspaceFilterToTail
                                    ? sessionListProps.headerAction
                                    : (sessionListProps.headerAction ??
                                      sectionHeaderFilterAction ??
                                      undefined)
                                }
                              />
                            ) : null}
                            {afterSessionListContent}
                            {statusTiers ? (
                              // Snoozed and settled conversations leave their groups for sections at the end.
                              <SidebarUpdatedSessionList
                                items={updatedItems ?? []}
                                now={now}
                                isMobile={isMobile}
                                grouping="status-tail"
                                statusTiers={statusTiers}
                                selectedItemId={updatedSelectedItemId ?? null}
                                labels={mergedLabels.updated}
                                collapsedBuckets={updatedBucketsCollapsed}
                                revealedRowsByBucket={updatedRevealedRows}
                                onSelectItem={onSelectUpdatedItem}
                                onToggleBucket={onToggleUpdatedBucket}
                                onShowMore={onShowMoreUpdatedRows}
                                onShowLess={onShowLessUpdatedRows}
                                onMarkSectionRead={onMarkSectionRead}
                                onArchiveSettled={onArchiveSettled}
                                onArchiveItem={onArchiveUpdatedItem}
                                onMarkItemUnread={onMarkUpdatedItemUnread}
                                onRenameItem={onRenameUpdatedItem}
                                onSetItemParentConversation={onSetUpdatedItemParentConversation}
                                onTogglePinItem={onToggleUpdatedItemPinned}
                                onSnoozeItem={onSnoozeUpdatedItem}
                                onSettleItem={onSettleUpdatedItem}
                                onMoveItemToFocus={onMoveUpdatedItemToFocus}
                                pinSectionMenu={unpinnedPinSectionMenu}
                                onCopyItemUrl={onCopyUpdatedItemUrl}
                                onShareItemWithTeam={onShareUpdatedItemWithTeam}
                                onOpenPullRequest={onOpenUpdatedItemPullRequest}
                                getItemHref={getUpdatedItemHref}
                                headerAction={
                                  assignWorkspaceFilterToTail
                                    ? (sectionHeaderFilterAction ?? undefined)
                                    : undefined
                                }
                              />
                            ) : null}
                          </>
                        );
                      })()}
                    </>
                  )}
                  {organizeMode === 'workspace' && !topContent && !sessionListProps ? (
                    <div {...stylex.props(shellStyles.repoStack)}>
                      {repoSections.map((section, sectionIndex) => (
                        <div key={section.id} {...stylex.props(shellStyles.repoGroup)}>
                          <div
                            className={cn(
                              SIDEBAR_CONTROL_TEXT_CLASS,
                              stylex.props(shellStyles.repoHeader).className
                            )}
                          >
                            <Github {...stylex.props(shellStyles.repoHeaderGlyph)} />
                            <span {...stylex.props(shellStyles.clipped)}>
                              {section.repoFullName}
                            </span>
                            {sectionIndex === 0 && sectionHeaderFilterAction ? (
                              <span {...stylex.props(shellStyles.repoHeaderAction)}>
                                {sectionHeaderFilterAction}
                              </span>
                            ) : null}
                          </div>

                          {/* A project with no sessions yet is its header alone, not an empty tray. */}
                          {section.items.length > 0 ? (
                            <GlassSurface
                              className={stylex.props(shellStyles.trayPadding).className}
                            >
                              <ul>
                                {section.items.map((item) => (
                                  <li key={item.id} {...stylex.props(shellStyles.trayItem)}>
                                    <div
                                      className={cn(
                                        SIDEBAR_ROW_TEXT_CLASS,
                                        stylex.props(
                                          shellStyles.repoRow,
                                          item.isSelected
                                            ? shellStyles.repoRowSelected
                                            : shellStyles.repoRowIdle
                                        ).className
                                      )}
                                    >
                                      <span {...stylex.props(shellStyles.repoDot)} />
                                      <span {...stylex.props(shellStyles.repoTitle)}>
                                        {item.title}
                                      </span>
                                      {item.ageLabel ? (
                                        <span
                                          className={cn(
                                            SIDEBAR_CAPTION_TEXT_CLASS,
                                            stylex.props(shellStyles.repoAge).className
                                          )}
                                        >
                                          {item.ageLabel}
                                        </span>
                                      ) : null}
                                    </div>
                                  </li>
                                ))}
                              </ul>
                            </GlassSurface>
                          ) : null}
                        </div>
                      ))}

                      <div {...stylex.props(shellStyles.chatsPadding)}>
                        {resolvedChatsSessionListProps ? (
                          <SessionList
                            {...resolvedChatsSessionListProps}
                            className={chatsSessionListClassName}
                          />
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </PluginSidebar>
              )}
            </div>
          </ScrollArea>

          {bottomFloatingContent ? (
            <div
              className={cn(
                stylex.props(
                  shellStyles.floating,
                  isMobile
                    ? shellStyles.floatingMobile
                    : rail
                      ? shellStyles.floatingDesktopRail
                      : shellStyles.floatingDesktop
                ).className
              )}
            >
              <div {...stylex.props(shellStyles.floatingContent)}>{bottomFloatingContent}</div>
            </div>
          ) : null}

          {!rail || isMobile ? (
            <div
              className={cn(
                getLoroSidebarFooterClassName(isMobile),
                !isMobile && stylex.props(footerStyles.desktop).className
              )}
              data-sidebar-footer
            >
              {!isMobile ? (
                <div {...stylex.props(footerStyles.workspace)}>
                  {renderWorkspaceControl('top')}
                  <AuthRecoveryEntrySlot />
                </div>
              ) : null}
              <div {...stylex.props(footerStyles.actions)}>
                {' '}
                {!isMobile && footerLeadingAction ? (
                  footerLeadingAction
                ) : (
                  <Menu.Root>
                    <Menu.Trigger
                      render={
                        <IconButton ref={helpButtonRef} label={t('menu.help', 'Help')}>
                          <CircleHelp {...stylex.props(shellStyles.glyphFull)} strokeWidth={1.5} />
                        </IconButton>
                      }
                    />
                    <Menu.Content side={isMobile ? 'top' : 'right'} align="end" minWidth={160}>
                      {renderHelpMenuItems()}
                    </Menu.Content>
                  </Menu.Root>
                )}
                {/* Keep the Archive icon steady while active; WebArchiveScreen's
                  header owns the explicit back affordance. Clicking the active
                  icon still returns cleanly to the previous page or Home. */}
                <IconButton
                  label={
                    activeNav === 'archive'
                      ? t('archive.leave', 'Leave Archive')
                      : t('archive.title', 'Archive')
                  }
                  title={activeNav === 'archive' ? t('archive.leave', 'Leave Archive') : undefined}
                  active={activeNav === 'archive'}
                  onPointerEnter={preloadArchiveRoute}
                  onFocus={preloadArchiveRoute}
                  onClick={
                    activeNav === 'archive'
                      ? () => {
                          if (canGoBack && commands.execute('nav.back')) return;
                          if (canGoBack) {
                            window.history.back();
                            return;
                          }
                          onHomeClicked?.();
                        }
                      : onArchiveClicked
                  }
                >
                  <Archive {...stylex.props(shellStyles.glyphFull)} strokeWidth={1.5} />
                </IconButton>
                <IconButton
                  label={t('settings.title', 'Settings')}
                  onClick={onSettingsClicked}
                  onPointerEnter={onSettingsIntent}
                  onFocus={onSettingsIntent}
                >
                  {settingsIcon ?? (
                    <Settings {...stylex.props(shellStyles.glyphFull)} strokeWidth={1.5} />
                  )}
                </IconButton>
              </div>

              {isMobile ? (
                <SidebarFilterMenu
                  organize={organizeMode}
                  scope={chatScope}
                  onOrganizeChange={onOrganizeModeChange}
                  onScopeChange={onChatScopeChange}
                  showUpdatedProjectNames={showUpdatedProjectNames}
                  onShowUpdatedProjectNamesChange={onShowUpdatedProjectNamesChange}
                  showBranchNames={showBranchNames}
                  onShowBranchNamesChange={onShowBranchNamesChange}
                  hideEmptyProjects={hideEmptyProjects}
                  onHideEmptyProjectsChange={onHideEmptyProjectsChange}
                  onMarkAllRead={onMarkAllRead}
                  hasUnreadItems={hasUnreadItems}
                  labels={mergedLabels.filter}
                />
              ) : null}
            </div>
          ) : null}
        </div>
        {pinSectionActions ? (
          <PinSectionNameDialog
            target={
              createSectionMoveItemId !== null
                ? { kind: 'create', moveItemId: createSectionMoveItemId }
                : null
            }
            onClose={() => setCreateSectionMoveItemId(null)}
            onSubmit={async (name) => {
              if (createSectionMoveItemId === null) return;
              await pinSectionActions.onCreateSection(name, createSectionMoveItemId);
            }}
          />
        ) : null}
      </div>
    </>
  );
});

LoroSidebar.displayName = 'LoroSidebar';

const themeStyles = stylex.create({
  row: { display: 'inline-flex' },
  glyph: { maxWidth: '280px' },
  row2: { display: 'flex', minWidth: 0, alignItems: 'center', gap: themeSpace[1.5] },
  layout: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  glyph2: { height: themeSpace[4], width: themeSpace[4] },
});

const shortcutStyles = stylex.create({
  slot: {
    display: 'flex',
    marginLeft: 'auto',
    flexShrink: 0,
    alignItems: 'center',
    paddingLeft: themeSpace[2],
    opacity: {
      default: 0,
      '@media (hover: hover)': { [stylex.when.ancestor(':hover')]: 1 },
      [stylex.when.ancestor(':focus-visible')]: 1,
    },
  },
  held: {
    opacity: 1,
    transitionProperty: {
      default: 'opacity',
      '@media (prefers-reduced-motion: reduce)': 'none',
    },
    transitionDuration: duration.slow,
    transitionTimingFunction: 'cubic-bezier(0.42, 0, 1, 1)',
  },
});
