import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import * as stylex from '@stylexjs/stylex';
import { LayoutGroup, MotionConfig, motion } from 'framer-motion';
import { colors, shadow, sheen } from '@lody/ui/tokens/colors.stylex';
import { space, radius, control } from '@lody/ui/tokens/scales.stylex';
import { ContextMenu } from '@lody/ui/context-menu';
import { tabPillStyles } from '../shared/tab-pill-strip';
import {
  ExternalLink,
  FileDiff,
  Files,
  GitPullRequest,
  MessageSquare,
  MonitorPlay,
  Plus,
  Smartphone,
  X,
} from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { FileIcon } from '@/components/icons/file-icons';
import { useHorizontalWheelScroll } from '@/hooks/use-horizontal-wheel-scroll';
import { ScrollArea } from '@lody/ui/scroll-area';
import { Menu } from '@/ui/menu';
import { cn } from '@/lib/utils';
import { WINDOW_DRAG_EXEMPT_CLASS, useWindowDragRegionStyle } from '@/ui/window-drag-region';
import {
  getEffectiveSidePanelTabSplit,
  getSidePanelTabCloseFallback,
  getSidePanelTabStateAfterClose,
  getSideSessionPanelTabId,
  isDetachableSidePanelKind,
  isMultiInstanceSidePanelKind,
  isSameDropIntent,
  isSplittableSidePanelKind,
  isViewerTabId,
  parseSideSessionPanelTabId,
  resolveSidePanelDropIntent,
  type PersistablePanelInstanceKind,
  type SidePanelKind,
  type SidePanelTabDropIntent,
  type SidePanelTabSlotSpan,
  type SidePanelTabSplit,
} from './side-panel';

export {
  getEffectiveSidePanelTabSplit,
  getSidePanelTabCloseFallback,
  getSidePanelTabStateAfterClose,
  getSideSessionPanelTabId,
  isViewerTabId,
  parseSideSessionPanelTabId,
  type SidePanelTabDropIntent,
  type SidePanelTabSplit,
};

export type SessionSidePanelTabItem = {
  id: string;
  label: string;
  kind:
    | 'files'
    | 'changes'
    | 'pr'
    | 'browser'
    | 'ios-simulator'
    | 'android-emulator'
    | 'session'
    | 'file'
    | 'diff';
  filePath?: string;
  closeable?: boolean;
  dirty?: boolean;
  saving?: boolean;
  conflict?: boolean;
  pending?: boolean;
  disabled?: boolean;
};

export type SessionSidePanelOption = Omit<SessionSidePanelTabItem, 'id' | 'kind'> & {
  id: PersistablePanelInstanceKind | 'side-session';
  kind: 'files' | 'changes' | 'pr' | 'browser' | 'ios-simulator' | 'android-emulator' | 'session';
};

export type SidePanelTabSelection = {
  activeSidebarTabId: string | null;
  activeSideSessionId: string | null;
  activeViewerTabId: string | null;
};

/**
 * Resolves the complete right-panel selection in one step. Panel instances,
 * side chats, and viewers share one surface, so activating one clears the
 * other two even when the activation came from content rather than the strip.
 */
export function getSidePanelTabSelection(tabId: string | null): SidePanelTabSelection {
  if (tabId !== null && isViewerTabId(tabId)) {
    return {
      activeSidebarTabId: null,
      activeSideSessionId: null,
      activeViewerTabId: tabId,
    };
  }

  const sideSessionId = tabId === null ? null : parseSideSessionPanelTabId(tabId);
  if (sideSessionId) {
    return {
      activeSidebarTabId: null,
      activeSideSessionId: sideSessionId,
      activeViewerTabId: null,
    };
  }

  return {
    activeSidebarTabId: tabId,
    activeSideSessionId: null,
    activeViewerTabId: null,
  };
}

export function getSideChatLauncherState(args: {
  providerSupportsFork: boolean;
  machineOffline: boolean;
}): 'hidden' | 'disabled' | 'enabled' {
  if (!args.providerSupportsFork) return 'hidden';
  if (args.machineOffline) return 'disabled';
  return 'enabled';
}

export const isSplittableSidePanelTabKind = (kind: SessionSidePanelTabItem['kind']): boolean =>
  isSplittableSidePanelKind(kind);

/**
 * Backwards-compatible wrapper for split-only drop resolution (also covered by
 * `resolveSidePanelDropIntent` for reorder + split + detach).
 */
export function resolveSidePanelTabDropIntent(args: {
  draggedTabId: string;
  pointerX: number;
  split: SidePanelTabSplit | null;
  targets: readonly { id: string; left: number; right: number }[];
  group: { left: number; right: number } | null;
}): SidePanelTabDropIntent {
  return resolveSidePanelDropIntent({
    draggedTabId: args.draggedTabId,
    draggedKind: 'ios-simulator',
    pointerX: args.pointerX,
    pointerY: 20,
    barRect: { top: 0, bottom: 40 },
    viewport: { width: 100_000, height: 100_000 },
    detachable: false,
    detachArmed: false,
    splitEnabled: true,
    reorderEnabled: false,
    split: args.split,
    slots: args.targets.map((target) => ({
      id: target.id,
      kind: 'ios-simulator' as SidePanelKind,
      left: target.left,
      right: target.right,
    })),
    group: args.group,
  });
}

type SessionSidePanelTabBarProps = {
  tabs: SessionSidePanelTabItem[];
  activeTabId: string | null;
  /** Panels available in the `+` menu; omit/empty disables the menu (e.g. landing preview). */
  availablePanels?: SessionSidePanelOption[];
  onTabSelect: (tabId: string) => void;
  onTabClose: (tabId: string) => void;
  onPanelOpen?: (panelId: SessionSidePanelOption['id']) => void;
  addPanelLabel?: string;
  closeTabLabel: (tabLabel: string) => string;
  /** Reorder any tab to a visual slot index (`0..visualSlotCount`). */
  onTabReorder?: (draggedTabId: string, targetSlotIndex: number) => void;
  /** Pop a tab out into an independent floating window at optional screen coordinates. */
  onTabDetach?: (tabId: string, coords?: { screenX?: number; screenY?: number }) => void;
  /** Close every tab in the strip except `tabId`. */
  onCloseOtherTabs?: (tabId: string) => void;
  /** Tabs drawn as one group; omit to disable drag-to-split entirely. */
  split?: SidePanelTabSplit | null;
  /** A drop paired two tabs (or swapped a pair); `draggedTabId` moved. */
  onTabsSplit?: (split: SidePanelTabSplit, draggedTabId: string) => void;
  /** A group member was dragged out of its group, optionally onto a new slot. */
  onTabUnsplit?: (tabId: string, targetSlotIndex?: number) => void;
  /** Label shown on the floating tear-off ghost preview. */
  detachHintLabel?: string;
  openInNewWindowLabel?: string;
  closeOtherTabsLabel?: string;
  duplicatePanelLabel?: (panelLabel: string) => string;
  /** Sits immediately left of the + button; empty for tabs with no actions. */
  moreSlot?: ReactNode;
  endSlot?: ReactNode;
  className?: string;
  xstyle?: stylex.StyleXStyles;
};

const DRAG_ACTIVATION_DISTANCE_PX = 5;
const LONG_PRESS_DETACH_MS = 220;

const pulse = stylex.keyframes({ '0%, 100%': { opacity: 1 }, '50%': { opacity: 0.5 } });

const styles = stylex.create({
  busySpinner: { width: '14px', height: '14px', color: colors.tertiaryLabel },
  addMenu: { minWidth: '160px' },
  emptyState: {
    containerName: 'empty-panel',
    containerType: 'inline-size',
    display: 'flex',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    padding: space[6],
  },
  emptyContent: {
    width: '100%',
    maxWidth: '20rem',
    textAlign: 'center',
  },
  emptyTitle: {
    fontSize: '0.875rem',
    lineHeight: '1.25rem',
    fontWeight: 500,
    color: 'hsl(var(--foreground))',
  },
  emptyGrid: {
    display: 'grid',
    gridAutoRows: 'minmax(40px, 1fr)',
    gridTemplateColumns: {
      default: 'repeat(1, minmax(0, 1fr))',
      '@container empty-panel (min-width: 320px)': 'repeat(2, minmax(0, 1fr))',
    },
    gap: space[2],
    marginTop: '16px',
  },
  emptyAction: {
    display: 'flex',
    minHeight: '40px',
    alignItems: 'center',
    gap: space[2],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.7)',
    borderRadius: 'var(--radius-md)',
    backgroundColor: {
      default: 'hsl(var(--background))',
      ':hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--hover))',
      },
      ':disabled:hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--background))',
      },
    },
    paddingInline: space[3],
    textAlign: 'left',
    fontSize: '0.875rem',
    lineHeight: '1.25rem',
    color: {
      default: 'hsl(var(--foreground))',
      ':hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--hover-foreground))',
      },
      ':disabled:hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--foreground))',
      },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
    outline: {
      default: null,
      ':focus-visible': {
        default: 'none',
        '@media (forced-colors: active)': '2px solid transparent',
      },
    },
    outlineOffset: {
      default: null,
      ':focus-visible': {
        default: null,
        '@media (forced-colors: active)': '2px',
      },
    },
    boxShadow: { default: null, ':focus-visible': 'none' },
    cursor: {
      default: null,
      ':disabled': 'not-allowed',
    },
    opacity: {
      default: null,
      ':disabled': 0.45,
    },
  },
  emptyActionLabel: {
    minWidth: 0,
  },
  container: {
    containerName: 'side-tabs',
    containerType: 'inline-size',
    display: 'flex',
    minWidth: 0,
    alignItems: 'center',
    gap: space[1],
    paddingInline: '8px',
  },
  viewport: {
    minWidth: 0,
    flex: 1,
  },
  tabList: {
    position: 'relative',
    display: 'flex',
    width: '100%',
    minWidth: 0,
    height: '40px',
    alignItems: 'center',
    gap: space[1.5],
  },
  tab: {
    position: 'relative',
    display: 'flex',
    height: '28px',
    maxWidth: {
      default: '180px',
      '@container side-tabs (width < 420px)': '175px',
    },
    minWidth: '64px',
    flexShrink: 1,
    alignItems: 'center',
    gap: space[1.5],
    borderRadius: 'var(--radius-md)',
    cursor: 'default',
    fontSize: '0.9em',
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke, opacity, transform, box-shadow',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  tabPadded: {
    paddingInline: '8px',
  },
  tabActive: {
    minWidth: '100px',
  },
  tabCompact: {
    paddingInline: '8px',
  },
  tabBusy: {
    cursor: 'wait',
    opacity: 0.7,
  },
  tabDraggable: {
    touchAction: 'none',
    userSelect: 'none',
  },
  tabArmed: {
    transform: 'scale(1.03)',
    boxShadow: '0 4px 14px -4px rgb(0 0 0 / 0.25)',
    zIndex: 2,
  },
  tabDragging: {
    opacity: 0.55,
    zIndex: 2,
  },
  tabDetaching: {
    opacity: 0.28,
  },
  tabDropTarget: {
    boxShadow: 'inset 0 0 0 1.5px hsl(var(--ring) / 0.75)',
    backgroundColor: 'color-mix(in oklab, hsl(var(--ring)) 14%, transparent)',
  },
  dropIndicator: {
    position: 'fixed',
    width: '2px',
    borderRadius: radius.full,
    backgroundColor: 'hsl(var(--primary))',
    pointerEvents: 'none',
    zIndex: 9999,
  },
  dragGhost: {
    position: 'fixed',
    top: 0,
    left: 0,
    zIndex: 10000,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    height: '32px',
    maxWidth: '280px',
    paddingInline: '10px',
    borderRadius: 'var(--radius-md)',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border))',
    backgroundColor: 'hsl(var(--popover))',
    color: 'hsl(var(--popover-foreground))',
    fontSize: '0.8125rem',
    fontWeight: 500,
    boxShadow: '0 10px 28px -6px rgb(0 0 0 / 0.32)',
    pointerEvents: 'none',
    userSelect: 'none',
  },
  dragGhostDetaching: {
    borderColor: 'hsl(var(--primary) / 0.7)',
    boxShadow: '0 14px 36px -8px rgb(0 0 0 / 0.4)',
  },
  dragGhostHint: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    marginInlineStart: '4px',
    paddingInline: '6px',
    paddingBlock: '2px',
    borderRadius: 'var(--radius-sm)',
    backgroundColor: 'hsl(var(--primary) / 0.14)',
    color: 'hsl(var(--primary))',
    fontSize: '0.72rem',
    fontWeight: 500,
    whiteSpace: 'nowrap',
  },
  dragGhostHintIcon: {
    width: '11px',
    height: '11px',
    flexShrink: 0,
  },
  // A split pair reads as one tab holding two: `@lody/ui`'s tab-strip tray
  // with the focused member as its one raised key. The minimum includes two
  // 64px tabs, a 2px gap and 4px padding; the active minimum adds 36px.
  group: {
    position: 'relative',
    display: 'flex',
    height: '32px',
    minWidth: '134px',
    flexShrink: 1,
    alignItems: 'center',
    gap: '2px',
    padding: '2px',
    borderRadius: 'calc(var(--radius-md) + 2px)',
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  groupInactive: {
    backgroundColor: 'color-mix(in oklab, hsl(var(--foreground)) 3.5%, transparent)',
  },
  groupActive: {
    minWidth: '170px',
    backgroundColor: colors.trayBackground,
  },
  groupDetaching: {
    boxShadow: 'inset 0 0 0 1px hsl(var(--border))',
    backgroundColor: 'transparent',
  },
  groupMember: {
    height: '26px',
  },
  groupMemberFocused: {
    backgroundColor: colors.trayRaised,
    backgroundImage: sheen.raised,
    boxShadow: shadow.raised,
    color: colors.label,
  },
  groupMemberBackground: {
    backgroundColor: {
      default: 'transparent',
      ':hover': {
        default: null,
        '@media (hover: hover)': 'color-mix(in oklab, hsl(var(--foreground)) 4%, transparent)',
      },
    },
    color: colors.label,
  },
  groupMemberIdle: {
    backgroundColor: {
      default: 'transparent',
      ':hover': {
        default: null,
        '@media (hover: hover)': 'color-mix(in oklab, hsl(var(--foreground)) 4%, transparent)',
      },
    },
    color: {
      default: 'hsl(var(--tab-inactive-foreground))',
      ':hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--tab-hover-foreground))',
      },
    },
  },
  iconSlot: {
    flexShrink: 0,
  },
  tabLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  monoLabel: {
    fontFamily: 'var(--font-mono)',
  },
  dirtyMark: {
    width: '6px',
    height: '6px',
    flexShrink: 0,
    borderRadius: radius.full,
  },
  conflictMark: {
    backgroundColor: 'hsl(var(--status-danger))',
  },
  savingMark: {
    backgroundColor: 'hsl(var(--status-info))',
    animationName: pulse,
    animationDuration: '2s',
    animationTimingFunction: 'ease-in-out',
    animationIterationCount: 'infinite',
  },
  dirtyWarningMark: {
    backgroundColor: 'hsl(var(--status-warning))',
  },
  closeButton: {
    marginInlineStart: 'auto',
    flexShrink: 0,
    borderRadius: 'var(--radius-sm)',
    padding: '2px',
    transitionProperty: 'opacity, background-color, color',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
    backgroundColor: {
      default: null,
      ':hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--muted-foreground) / 0.1)',
      },
    },
    color: {
      default: null,
      ':hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--tab-hover-foreground))',
      },
    },
  },
  closeInactive: {
    opacity: {
      default: 0,
      [stylex.when.ancestor(':where([role="tab"]):hover')]: {
        default: null,
        '@media (hover: hover)': 1,
      },
    },
  },
  closeVisible: {
    opacity: 1,
  },
  closeIcon: {
    width: '12px',
    height: '12px',
  },
  tabGlyph: {
    width: '14px',
    height: '14px',
  },
  tabGlyphDimmed: {
    width: '14px',
    height: '14px',
    opacity: 0.7,
  },
  addGlyph: {
    width: '16px',
    height: '16px',
  },
  slot: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
  },
  addButton: {
    display: 'flex',
    width: '28px',
    height: '28px',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 'var(--radius-md)',
    color: {
      default: 'hsl(var(--muted-foreground))',
      ':hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--hover-foreground))',
      },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
    backgroundColor: {
      default: null,
      ':hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--hover))',
      },
      ':disabled:hover': {
        default: null,
        '@media (hover: hover)': 'transparent',
      },
    },
    outline: {
      default: null,
      ':focus-visible': {
        default: 'none',
        '@media (forced-colors: active)': '2px solid transparent',
      },
    },
    outlineOffset: {
      default: null,
      ':focus-visible': {
        default: null,
        '@media (forced-colors: active)': '2px',
      },
    },
    boxShadow: { default: null, ':focus-visible': 'none' },
    cursor: {
      default: null,
      ':disabled': 'default',
    },
    opacity: {
      default: null,
      ':disabled': control.disabledOpacity,
    },
  },
});

export function SidePanelTabIcon({
  tab,
}: {
  tab: Pick<SessionSidePanelTabItem, 'kind' | 'filePath' | 'pending'>;
}) {
  if (tab.pending) {
    return <Spinner className={stylex.props(styles.busySpinner).className} />;
  }
  switch (tab.kind) {
    case 'files':
      return <Files {...stylex.props(styles.tabGlyphDimmed)} />;
    case 'changes':
    case 'diff':
      return <FileDiff {...stylex.props(styles.tabGlyphDimmed)} />;
    case 'pr':
      return <GitPullRequest {...stylex.props(styles.tabGlyphDimmed)} />;
    case 'browser':
      return <MonitorPlay {...stylex.props(styles.tabGlyphDimmed)} />;
    case 'android-emulator':
    case 'ios-simulator':
      return <Smartphone {...stylex.props(styles.tabGlyphDimmed)} />;
    case 'session':
      return <MessageSquare {...stylex.props(styles.tabGlyphDimmed)} />;
    case 'file':
      return tab.filePath ? (
        <FileIcon filePath={tab.filePath} {...stylex.props(styles.tabGlyph)} />
      ) : (
        <Files {...stylex.props(styles.tabGlyphDimmed)} />
      );
  }

  return null;
}

const TAB_LAYOUT_TRANSITION = {
  layout: { type: 'spring', stiffness: 520, damping: 42, mass: 0.8 },
  default: { duration: 0.18, ease: [0.4, 0, 0.2, 1] },
} as const;

type ActiveDragState = {
  tabId: string;
  tab: SessionSidePanelTabItem;
  pointerId: number;
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  dragging: boolean;
  detachArmed: boolean;
  intent: SidePanelTabDropIntent;
  indicatorRect: { left: number; top: number; height: number } | null;
};

type SidePanelTabProps = {
  tab: SessionSidePanelTabItem;
  active: boolean;
  /** Member styling inside a split group; null for a standalone tab. */
  groupRole: 'focused' | 'background' | 'idle' | null;
  draggable: boolean;
  armed: boolean;
  dragging: boolean;
  detaching: boolean;
  dropTarget: boolean;
  closeTabLabel: (tabLabel: string) => string;
  openInNewWindowLabel: string;
  closeOtherTabsLabel: string;
  duplicatePanelLabel?: string;
  canDetach: boolean;
  canCloseOthers: boolean;
  registerElement: (element: HTMLDivElement | null) => void;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onDetach?: () => void;
  onDuplicate?: () => void;
  onCloseOthers?: () => void;
  onPointerStart: (tab: SessionSidePanelTabItem, event: ReactPointerEvent<HTMLDivElement>) => void;
  consumeSuppressedClick: () => boolean;
};

function SidePanelTab({
  tab,
  active,
  groupRole,
  draggable,
  armed,
  dragging,
  detaching,
  dropTarget,
  closeTabLabel,
  openInNewWindowLabel,
  closeOtherTabsLabel,
  duplicatePanelLabel,
  canDetach,
  canCloseOthers,
  registerElement,
  onSelect,
  onClose,
  onDetach,
  onDuplicate,
  onCloseOthers,
  onPointerStart,
  consumeSuppressedClick,
}: SidePanelTabProps) {
  const busy = tab.pending || tab.disabled;
  const saveStateLabel = tab.saving
    ? 'saving'
    : tab.conflict
      ? 'conflict'
      : tab.dirty
        ? 'dirty'
        : null;
  const pillStyle =
    groupRole === 'focused'
      ? styles.groupMemberFocused
      : groupRole === 'background'
        ? styles.groupMemberBackground
        : groupRole === 'idle'
          ? styles.groupMemberIdle
          : active
            ? tabPillStyles.active
            : tabPillStyles.inactive;

  const hasContextMenu = Boolean(
    !busy && (canDetach || duplicatePanelLabel || tab.closeable || canCloseOthers)
  );

  const tabNode = (
    <motion.div
      ref={registerElement}
      layout="position"
      layoutId={tab.id}
      role="tab"
      tabIndex={active ? 0 : -1}
      aria-selected={active}
      aria-label={tab.label}
      title={tab.label}
      onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
        if (!draggable || busy || event.button !== 0) return;
        if (event.target instanceof Element && event.target.closest('button')) return;
        onPointerStart(tab, event);
      }}
      className={cn(
        stylex.props(
          stylex.defaultMarker(),
          styles.tab,
          tab.closeable ? styles.tabPadded : styles.tabCompact,
          active && styles.tabActive,
          pillStyle,
          groupRole !== null && styles.groupMember,
          draggable && styles.tabDraggable,
          armed && !dragging && styles.tabArmed,
          dragging && styles.tabDragging,
          detaching && styles.tabDetaching,
          dropTarget && styles.tabDropTarget,
          busy && styles.tabBusy
        ).className,
        WINDOW_DRAG_EXEMPT_CLASS
      )}
      onClick={() => {
        if (consumeSuppressedClick()) return;
        if (!busy) onSelect(tab.id);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (!busy) onSelect(tab.id);
        }
      }}
    >
      <span {...stylex.props(styles.iconSlot)}>
        <SidePanelTabIcon tab={tab} />
      </span>
      {saveStateLabel ? (
        <span
          {...stylex.props(
            styles.dirtyMark,
            tab.conflict
              ? styles.conflictMark
              : tab.saving
                ? styles.savingMark
                : styles.dirtyWarningMark
          )}
          aria-hidden="true"
        />
      ) : null}
      <span
        {...stylex.props(
          styles.tabLabel,
          tab.closeable && (tab.kind === 'file' || tab.kind === 'diff') && styles.monoLabel
        )}
      >
        {tab.label}
      </span>
      {tab.closeable ? (
        <button
          type="button"
          disabled={busy}
          {...stylex.props(styles.closeButton, active ? styles.closeVisible : styles.closeInactive)}
          aria-label={closeTabLabel(tab.label)}
          onClick={(event) => {
            event.stopPropagation();
            if (!busy) onClose(tab.id);
          }}
        >
          <X {...stylex.props(styles.closeIcon)} />
        </button>
      ) : null}
    </motion.div>
  );

  if (!hasContextMenu) {
    return tabNode;
  }

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger>{tabNode}</ContextMenu.Trigger>
      <ContextMenu.Content minWidth={180}>
        {canDetach && onDetach ? (
          <ContextMenu.Item icon={<ExternalLink size={14} />} onClick={onDetach}>
            {openInNewWindowLabel}
          </ContextMenu.Item>
        ) : null}
        {duplicatePanelLabel && onDuplicate ? (
          <ContextMenu.Item icon={<Plus size={14} />} onClick={onDuplicate}>
            {duplicatePanelLabel}
          </ContextMenu.Item>
        ) : null}
        {(canDetach || duplicatePanelLabel) && (tab.closeable || canCloseOthers) ? (
          <ContextMenu.Separator />
        ) : null}
        {tab.closeable ? (
          <ContextMenu.Item icon={<X size={14} />} onClick={() => onClose(tab.id)}>
            {closeTabLabel(tab.label)}
          </ContextMenu.Item>
        ) : null}
        {canCloseOthers && onCloseOthers ? (
          <ContextMenu.Item onClick={onCloseOthers}>{closeOtherTabsLabel}</ContextMenu.Item>
        ) : null}
      </ContextMenu.Content>
    </ContextMenu.Root>
  );
}

export function SessionSidePanelEmptyState({
  panels,
  onPanelOpen,
  title,
}: {
  panels: SessionSidePanelOption[];
  onPanelOpen: (panelId: SessionSidePanelOption['id']) => void;
  title: string;
}) {
  return (
    <div {...stylex.props(styles.emptyState)}>
      <div {...stylex.props(styles.emptyContent)}>
        <div {...stylex.props(styles.emptyTitle)}>{title}</div>
        <div {...stylex.props(styles.emptyGrid)}>
          {panels.map((panel) => (
            <button
              key={panel.id}
              type="button"
              disabled={panel.disabled}
              {...stylex.props(styles.emptyAction)}
              onClick={() => onPanelOpen(panel.id)}
            >
              <SidePanelTabIcon tab={panel} />
              <span {...stylex.props(styles.emptyActionLabel)}>{panel.label}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export const SessionSidePanelTabBar = memo(function SessionSidePanelTabBar({
  tabs,
  activeTabId,
  availablePanels = [],
  onTabSelect,
  onTabClose,
  onPanelOpen = () => undefined,
  addPanelLabel = 'Add panel',
  closeTabLabel,
  onTabReorder,
  onTabDetach,
  onCloseOtherTabs,
  split = null,
  onTabsSplit,
  onTabUnsplit,
  detachHintLabel = 'Release to open in new window',
  openInNewWindowLabel = 'Open in new window',
  closeOtherTabsLabel = 'Close other tabs',
  duplicatePanelLabel,
  moreSlot,
  endSlot,
  className,
  xstyle,
}: SessionSidePanelTabBarProps) {
  const windowDragStyle = useWindowDragRegionStyle();
  const layoutGroupId = useId();
  const barRef = useRef<HTMLDivElement | null>(null);
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  const tabElementsRef = useRef(new Map<string, HTMLDivElement>());
  const groupRef = useRef<HTMLDivElement>(null);
  const viewportRef = useHorizontalWheelScroll();
  const [drag, setDrag] = useState<ActiveDragState | null>(null);
  const dragRef = useRef<ActiveDragState | null>(null);
  dragRef.current = drag;
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickRef = useRef(false);

  const effectiveSplit = getEffectiveSidePanelTabSplit(
    split,
    tabs.map((tab) => tab.id)
  );
  const splittableTabCount = tabs.filter((tab) => isSplittableSidePanelTabKind(tab.kind)).length;
  const splitEnabled = Boolean(onTabsSplit && onTabUnsplit) && splittableTabCount >= 2;
  const reorderEnabled = Boolean(onTabReorder) && tabs.length > 1;
  const detachEnabled = Boolean(onTabDetach);
  const canDragAnyTab = reorderEnabled || detachEnabled;

  // Map visual slots in display order (each split group counts as one visual slot).
  const visualSlots = useMemo(() => {
    const result: Array<
      | { kind: 'single'; tab: SessionSidePanelTabItem }
      | { kind: 'group'; members: SessionSidePanelTabItem[] }
    > = [];
    let emittedGroup = false;
    for (const tab of tabs) {
      if (effectiveSplit?.includes(tab.id)) {
        if (emittedGroup) continue;
        emittedGroup = true;
        const members = effectiveSplit
          .map((id) => tabs.find((candidate) => candidate.id === id))
          .filter((candidate): candidate is SessionSidePanelTabItem => Boolean(candidate));
        if (members.length === 2) {
          result.push({ kind: 'group', members });
        }
        continue;
      }
      result.push({ kind: 'single', tab });
    }
    return result;
  }, [effectiveSplit, tabs]);

  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId]);

  const measureSlots = (): SidePanelTabSlotSpan[] => {
    const spans: SidePanelTabSlotSpan[] = [];
    for (const slot of visualSlots) {
      if (slot.kind === 'group') {
        const rect = groupRef.current?.getBoundingClientRect();
        if (rect) {
          spans.push({
            id: slot.members[0]!.id,
            kind: slot.members[0]!.kind,
            left: rect.left,
            right: rect.right,
            isSplitGroup: true,
          });
        }
      } else {
        const rect = tabElementsRef.current.get(slot.tab.id)?.getBoundingClientRect();
        if (rect) {
          spans.push({
            id: slot.tab.id,
            kind: slot.tab.kind,
            left: rect.left,
            right: rect.right,
          });
        }
      }
    }
    return spans;
  };

  const computeDropIndicator = (
    intent: SidePanelTabDropIntent,
    slots: readonly SidePanelTabSlotSpan[]
  ): { left: number; top: number; height: number } | null => {
    if (
      !intent ||
      (intent.kind !== 'reorder' && (intent.kind !== 'unsplit' || intent.targetSlotIndex === undefined))
    ) {
      return null;
    }
    const targetIndex = intent.targetSlotIndex!;
    const barRect = barRef.current?.getBoundingClientRect();
    if (!barRect || slots.length === 0) return null;
    let x: number;
    if (targetIndex <= 0) {
      x = slots[0]!.left - 3;
    } else if (targetIndex >= slots.length) {
      x = slots[slots.length - 1]!.right + 2;
    } else {
      x = (slots[targetIndex - 1]!.right + slots[targetIndex]!.left) / 2;
    }
    return {
      left: Math.round(x),
      top: Math.round(barRect.top + 8),
      height: Math.max(16, Math.round(barRect.height - 16)),
    };
  };

  const resolveIntentAt = (
    tab: SessionSidePanelTabItem,
    pointerX: number,
    pointerY: number,
    detachArmed: boolean
  ): {
    intent: SidePanelTabDropIntent;
    indicatorRect: { left: number; top: number; height: number } | null;
  } => {
    const barRect = barRef.current?.getBoundingClientRect() ?? { top: 0, bottom: 40 };
    const groupRect = groupRef.current?.getBoundingClientRect() ?? null;
    const slots = measureSlots();
    const intent = resolveSidePanelDropIntent({
      draggedTabId: tab.id,
      draggedKind: tab.kind,
      pointerX,
      pointerY,
      barRect: { top: barRect.top, bottom: barRect.bottom },
      viewport: {
        width: typeof window !== 'undefined' ? window.innerWidth : 100_000,
        height: typeof window !== 'undefined' ? window.innerHeight : 100_000,
      },
      detachable: detachEnabled && isDetachableSidePanelKind(tab.kind),
      detachArmed,
      splitEnabled,
      reorderEnabled,
      split: effectiveSplit,
      slots,
      group: groupRect ? { left: groupRect.left, right: groupRect.right } : null,
    });
    return {
      intent,
      indicatorRect: computeDropIndicator(intent, slots),
    };
  };

  const clearDragState = () => {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    setDrag(null);
  };

  // Global pointer & keyboard listeners while a drag/press session is active.
  useEffect(() => {
    if (!drag) return undefined;
    const activeDrag = drag;

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerId !== activeDrag.pointerId) return;
      const current = dragRef.current;
      if (!current) return;
      const dx = event.clientX - current.startX;
      const dy = event.clientY - current.startY;
      const distance = Math.hypot(dx, dy);
      if (!current.dragging && distance < DRAG_ACTIVATION_DISTANCE_PX) {
        return;
      }
      if (!current.dragging && longPressTimerRef.current !== null) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      const { intent, indicatorRect } = resolveIntentAt(
        current.tab,
        event.clientX,
        event.clientY,
        current.detachArmed
      );
      setDrag((prev) => {
        if (!prev || prev.pointerId !== event.pointerId) return prev;
        if (
          prev.dragging &&
          prev.clientX === event.clientX &&
          prev.clientY === event.clientY &&
          isSameDropIntent(prev.intent, intent)
        ) {
          return prev;
        }
        return {
          ...prev,
          dragging: true,
          clientX: event.clientX,
          clientY: event.clientY,
          intent,
          indicatorRect,
        };
      });
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (event.pointerId !== activeDrag.pointerId) return;
      const current = dragRef.current;
      clearDragState();
      if (!current || !current.dragging) return;

      suppressClickRef.current = true;
      requestAnimationFrame(() => {
        suppressClickRef.current = false;
      });

      const { intent } = resolveIntentAt(
        current.tab,
        event.clientX,
        event.clientY,
        current.detachArmed
      );
      if (!intent) return;
      if (intent.kind === 'detach') {
        onTabDetach?.(intent.tabId, { screenX: event.screenX, screenY: event.screenY });
      } else if (intent.kind === 'split') {
        onTabsSplit?.(intent.split, current.tabId);
      } else if (intent.kind === 'unsplit') {
        onTabUnsplit?.(intent.tabId, intent.targetSlotIndex);
      } else if (intent.kind === 'reorder') {
        onTabReorder?.(intent.tabId, intent.targetSlotIndex);
      }
    };

    const handlePointerCancel = (event: PointerEvent) => {
      if (event.pointerId !== activeDrag.pointerId) return;
      clearDragState();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        clearDragState();
      }
    };

    window.addEventListener('pointermove', handlePointerMove, true);
    window.addEventListener('pointerup', handlePointerUp, true);
    window.addEventListener('pointercancel', handlePointerCancel, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove, true);
      window.removeEventListener('pointerup', handlePointerUp, true);
      window.removeEventListener('pointercancel', handlePointerCancel, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  });

  useEffect(
    () => () => {
      if (longPressTimerRef.current !== null) {
        clearTimeout(longPressTimerRef.current);
      }
    },
    []
  );

  const startTabPointerPress = (
    tab: SessionSidePanelTabItem,
    event: ReactPointerEvent<HTMLDivElement>
  ) => {
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not support capture.
    }
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    const nextDrag: ActiveDragState = {
      tabId: tab.id,
      tab,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY,
      dragging: false,
      detachArmed: false,
      intent: null,
      indicatorRect: null,
    };
    setDrag(nextDrag);

    if (detachEnabled && isDetachableSidePanelKind(tab.kind)) {
      longPressTimerRef.current = setTimeout(() => {
        longPressTimerRef.current = null;
        setDrag((prev) =>
          prev && prev.tabId === tab.id && prev.pointerId === event.pointerId
            ? { ...prev, detachArmed: true }
            : prev
        );
      }, LONG_PRESS_DETACH_MS);
    }
  };

  const dropIntent = drag?.dragging ? drag.intent : null;
  const dropTargetId =
    drag?.dragging && dropIntent?.kind === 'split' && !effectiveSplit?.includes(drag.tabId)
      ? dropIntent.split.find((id) => id !== drag.tabId)
      : undefined;

  const getTabProps = (tab: SessionSidePanelTabItem): Omit<SidePanelTabProps, 'groupRole'> => {
    const active = tab.id === activeTabId;
    const isDraggable =
      !tab.pending &&
      !tab.disabled &&
      (canDragAnyTab || (splitEnabled && isSplittableSidePanelTabKind(tab.kind)));
    const isThisDragging = Boolean(drag?.dragging && drag.tabId === tab.id);
    const isThisDetaching = isThisDragging && dropIntent?.kind === 'detach';
    const isThisArmed = Boolean(drag?.detachArmed && drag.tabId === tab.id);
    const optionForKind = availablePanels.find((panel) => panel.kind === tab.kind);
    const canDuplicate =
      isMultiInstanceSidePanelKind(tab.kind) && Boolean(optionForKind && onPanelOpen);
    return {
      tab,
      active,
      draggable: isDraggable,
      armed: isThisArmed,
      dragging: isThisDragging,
      detaching: isThisDetaching,
      dropTarget: dropTargetId === tab.id,
      closeTabLabel,
      openInNewWindowLabel,
      closeOtherTabsLabel,
      duplicatePanelLabel:
        canDuplicate && optionForKind
          ? duplicatePanelLabel
            ? duplicatePanelLabel(optionForKind.label)
            : `New ${optionForKind.label}`
          : undefined,
      canDetach: detachEnabled && isDetachableSidePanelKind(tab.kind),
      canCloseOthers: Boolean(onCloseOtherTabs) && tabs.length > 1,
      registerElement: (element) => {
        if (element) tabElementsRef.current.set(tab.id, element);
        else tabElementsRef.current.delete(tab.id);
        if (active) activeTabRef.current = element;
      },
      onSelect: onTabSelect,
      onClose: onTabClose,
      onDetach: onTabDetach ? () => onTabDetach(tab.id) : undefined,
      onDuplicate:
        canDuplicate && optionForKind ? () => onPanelOpen(optionForKind.id) : undefined,
      onCloseOthers: onCloseOtherTabs ? () => onCloseOtherTabs(tab.id) : undefined,
      onPointerStart: startTabPointerPress,
      consumeSuppressedClick: () => {
        if (!suppressClickRef.current) return false;
        suppressClickRef.current = false;
        return true;
      },
    };
  };

  const containerStyleProps = stylex.props(styles.container, windowDragStyle, xstyle);

  return (
    <div
      ref={barRef}
      className={cn(containerStyleProps.className, className)}
      style={containerStyleProps.style}
    >
      <ScrollArea
        axis="horizontal"
        compact
        viewportRef={viewportRef}
        contentStyle={{ minWidth: 0, width: '100%' }}
        className={stylex.props(styles.viewport).className}
        // The strip sits in the window drag region; Electron hands pointer
        // events over a drag region to the OS, so the track would never see
        // hover or a press and could not be dragged.
        scrollbarClassName={WINDOW_DRAG_EXEMPT_CLASS}
      >
        <MotionConfig reducedMotion="user" transition={TAB_LAYOUT_TRANSITION}>
          <LayoutGroup id={layoutGroupId}>
            <div role="tablist" {...stylex.props(styles.tabList)}>
              {visualSlots.map((slot) => {
                if (slot.kind === 'group') {
                  const groupActive = slot.members.some((member) => member.id === activeTabId);
                  return (
                    <motion.div
                      key="split-group"
                      ref={groupRef}
                      role="group"
                      layout="position"
                      initial={{ opacity: 0.6, scale: 0.96 }}
                      animate={{ opacity: 1, scale: 1 }}
                      data-side-panel-tab-split=""
                      {...stylex.props(
                        styles.group,
                        groupActive ? styles.groupActive : styles.groupInactive,
                        dropIntent?.kind === 'unsplit' && styles.groupDetaching
                      )}
                    >
                      {slot.members.map((member) => (
                        <SidePanelTab
                          key={member.id}
                          {...getTabProps(member)}
                          groupRole={
                            !groupActive
                              ? 'idle'
                              : member.id === activeTabId
                                ? 'focused'
                                : 'background'
                          }
                        />
                      ))}
                    </motion.div>
                  );
                }
                return (
                  <SidePanelTab key={slot.tab.id} {...getTabProps(slot.tab)} groupRole={null} />
                );
              })}
            </div>
          </LayoutGroup>
        </MotionConfig>
      </ScrollArea>
      {moreSlot ? (
        <div className={cn(stylex.props(styles.slot).className, WINDOW_DRAG_EXEMPT_CLASS)}>
          {moreSlot}
        </div>
      ) : null}
      <Menu.Root>
        <Menu.Trigger
          render={
            <button
              type="button"
              disabled={availablePanels.length === 0}
              aria-label={addPanelLabel}
              className={cn(stylex.props(styles.addButton).className, WINDOW_DRAG_EXEMPT_CLASS)}
            >
              <Plus {...stylex.props(styles.addGlyph)} />
            </button>
          }
        >
          <button
            type="button"
            disabled={availablePanels.length === 0}
            aria-label={addPanelLabel}
            className={cn(stylex.props(styles.addButton).className, WINDOW_DRAG_EXEMPT_CLASS)}
          >
            <Plus {...stylex.props(styles.addGlyph)} />
          </button>
        </Menu.Trigger>
        <Menu.Content align="end" xstyle={styles.addMenu}>
          {availablePanels.map((panel) => (
            <Menu.Item
              key={panel.id}
              icon={<SidePanelTabIcon tab={panel} />}
              disabled={panel.disabled}
              onClick={() => onPanelOpen(panel.id)}
            >
              {panel.label}
            </Menu.Item>
          ))}
        </Menu.Content>
      </Menu.Root>
      {endSlot ? (
        <div className={cn(stylex.props(styles.slot).className, WINDOW_DRAG_EXEMPT_CLASS)}>
          {endSlot}
        </div>
      ) : null}
      {drag?.dragging && drag.indicatorRect && typeof document !== 'undefined'
        ? createPortal(
            <div
              data-side-panel-drop-indicator=""
              {...stylex.props(styles.dropIndicator)}
              style={{
                left: drag.indicatorRect.left,
                top: drag.indicatorRect.top,
                height: drag.indicatorRect.height,
              }}
            />,
            document.body
          )
        : null}
      {drag?.dragging && typeof document !== 'undefined'
        ? createPortal(
            <div
              data-side-panel-drag-ghost=""
              {...stylex.props(
                styles.dragGhost,
                dropIntent?.kind === 'detach' && styles.dragGhostDetaching
              )}
              style={{
                transform: `translate3d(${Math.round(drag.clientX + 12)}px, ${Math.round(drag.clientY - 16)}px, 0)`,
              }}
            >
              <span {...stylex.props(styles.iconSlot)}>
                <SidePanelTabIcon tab={drag.tab} />
              </span>
              <span {...stylex.props(styles.tabLabel)}>{drag.tab.label}</span>
              {dropIntent?.kind === 'detach' ? (
                <span {...stylex.props(styles.dragGhostHint)}>
                  <ExternalLink {...stylex.props(styles.dragGhostHintIcon)} />
                  {detachHintLabel}
                </span>
              ) : null}
            </div>,
            document.body
          )
        : null}
    </div>
  );
});
