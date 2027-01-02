import { startSessionMentionDrag } from '@/lib/session-mention-drag';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import * as stylex from '@stylexjs/stylex';
import { LayoutGroup, MotionConfig, motion } from 'framer-motion';
import {
  DndContext,
  PointerSensor,
  useDraggable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  type PointerSensorOptions,
} from '@dnd-kit/core';
import { colors, shadow, sheen } from '@lody/ui/tokens/colors.stylex';
import { space, radius, control } from '@lody/ui/tokens/scales.stylex';
import { ContextMenu } from '@lody/ui/context-menu';
import { tabPillStyles } from '../shared/tab-pill-strip';
import {
  Brain,
  ExternalLink,
  FileDiff,
  Files,
  GitPullRequest,
  LayoutList,
  MessageSquare,
  MessagesSquare,
  MonitorPlay,
  Plug,
  Plus,
  Smartphone,
  X,
} from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { FileIcon } from '@/components/icons/file-icons';
import { useHorizontalWheelScroll } from '@/hooks/use-horizontal-wheel-scroll';
import { ScrollArea } from '@lody/ui/scroll-area';
import { Menu } from '@/ui/menu';
import { dndPointerPoint } from '@/lib/dnd-pointer';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { cn } from '@lody/views/lib/cn';
import { WINDOW_DRAG_EXEMPT_CLASS, useWindowDragRegionStyle } from '@/ui/window-drag-region';
import {
  getEffectiveSidePanelTabSplit,
  groupSidePanelVisualSlots,
  isDetachableSidePanelKind,
  isMultiInstanceSidePanelKind,
  isSameDropIntent,
  isSplittableSidePanelKind,
  resolveSidePanelDropIntent,
  type PersistablePanelInstanceKind,
  type SidePanelKind,
  type SidePanelTabDropIntent,
  type SidePanelTabSlotSpan,
  type SidePanelTabSplit,
} from './side-panel';

export type SessionSidePanelTabItem = {
  id: string;
  label: string;
  kind: SidePanelKind;
  filePath?: string;
  closeable?: boolean;
  /**
   * A fixed view of its owner: it stays left of the scrolling tabs, outside drag
   * and split, and shows only its icon once other tabs need the room.
   */
  pinned?: boolean;
  /** The conversation this tab shows, dragged out of the bar as a mention. */
  mentionSessionId?: string;
  dirty?: boolean;
  saving?: boolean;
  conflict?: boolean;
  pending?: boolean;
  disabled?: boolean;
};

export type SessionSidePanelOption = Omit<SessionSidePanelTabItem, 'id' | 'kind'> &
  (
    | { [K in PersistablePanelInstanceKind]: { id: K; kind: K } }[PersistablePanelInstanceKind]
    | { id: 'side-session'; kind: 'session' }
  );

export function getSideChatLauncherState(args: {
  providerSupportsFork: boolean;
  machineOffline: boolean;
}): 'hidden' | 'disabled' | 'enabled' {
  if (!args.providerSupportsFork) return 'hidden';
  if (args.machineOffline) return 'disabled';
  return 'enabled';
}

type SessionSidePanelTabBarProps = {
  /**
   * Identity of the owning session/surface (e.g. `activeSession.id`). Changing
   * `scopeKey` remounts the tab strip and its Framer Motion `LayoutGroup` so
   * tab positions, scroll offset, and drag state never animate across scopes.
   */
  scopeKey: string;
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

const DRAG_ACTIVATION_DISTANCE_PX = 8;
const LONG_PRESS_DETACH_MS = 220;

const pulse = stylex.keyframes({ '0%, 100%': { opacity: 1 }, '50%': { opacity: 0.5 } });

const styles = stylex.create({
  busySpinner: { width: '14px', height: '14px', flexShrink: 0, color: colors.tertiaryLabel },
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
    maxWidth: '25rem',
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
      '@container empty-panel (min-width: 360px)': 'repeat(2, minmax(0, 1fr))',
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
    paddingBlock: space[2],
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
    boxSizing: 'border-box',
    containerName: 'side-tabs',
    containerType: 'inline-size',
    display: 'flex',
    width: '100%',
    minWidth: 0,
    alignItems: 'center',
    gap: space[1],
    paddingInlineStart: '4px',
    paddingInlineEnd: '8px',
  },
  viewport: {
    minWidth: 0,
    height: '100%',
    flex: 1,
  },
  viewportFadeRight: {
    maskImage: 'linear-gradient(to right, #000 0, #000 calc(100% - 28px), transparent 100%)',
    WebkitMaskImage: 'linear-gradient(to right, #000 0, #000 calc(100% - 28px), transparent 100%)',
  },
  viewportFadeLeft: {
    maskImage: 'linear-gradient(to right, transparent 0, #000 28px, #000 100%)',
    WebkitMaskImage: 'linear-gradient(to right, transparent 0, #000 28px, #000 100%)',
  },
  viewportFadeBoth: {
    maskImage:
      'linear-gradient(to right, transparent 0, #000 28px, #000 calc(100% - 28px), transparent 100%)',
    WebkitMaskImage:
      'linear-gradient(to right, transparent 0, #000 28px, #000 calc(100% - 28px), transparent 100%)',
  },
  tabList: {
    position: 'relative',
    display: 'flex',
    boxSizing: 'border-box',
    width: 'max-content',
    minWidth: '100%',
    height: '100%',
    minHeight: '36px',
    alignItems: 'center',
    gap: space[1],
    paddingInline: '4px',
  },
  tab: {
    position: 'relative',
    display: 'flex',
    height: '28px',
    maxWidth: {
      default: '200px',
      '@container side-tabs (width < 420px)': '180px',
    },
    minWidth: '72px',
    flexShrink: 0,
    alignItems: 'center',
    gap: '5px',
    borderRadius: 'var(--radius-md)',
    cursor: 'default',
    fontSize: '0.875em',
    fontWeight: 400,
  },
  tabPadded: {
    paddingInlineStart: '8px',
    paddingInlineEnd: '5px',
  },
  tabCompact: {
    paddingInline: '9px',
  },
  tabPinned: {
    height: 24,
    minWidth: 0,
    flexShrink: 1,
    paddingInline: space[2],
    gap: space[1],
  },
  pinnedIcon: {
    display: { default: 'inline-flex', '@container side-tabs (260px <= width < 300px)': 'none' },
  },
  pinnedLabel: {
    display: { default: 'inline', '@container side-tabs (width < 260px)': 'none' },
  },
  pinnedIdle: {
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
  },
  tabIconOnly: {
    minWidth: '28px',
    width: '28px',
    justifyContent: 'center',
    paddingInline: 0,
  },
  pinnedList: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
    paddingInlineStart: space[1],
  },
  pinnedListFlex: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
    // Horizontal scrolling also clips vertically. Leave room for the active tab's shadow.
    alignSelf: 'stretch',
    overflowX: 'auto',
    scrollbarWidth: 'none',
  },
  tabBusy: {
    cursor: 'wait',
    opacity: 0.7,
  },
  tabDraggable: {
    touchAction: 'none',
    userSelect: 'none',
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
  // with the focused member as its one raised key. Keep both members at their
  // readable minimums and let the horizontal ScrollArea scroll overflow.
  group: {
    position: 'relative',
    display: 'flex',
    height: '32px',
    minWidth: '150px',
    flexShrink: 0,
    alignItems: 'center',
    gap: '2px',
    padding: '2px',
    borderRadius: 'calc(var(--radius-md) + 2px)',
    transitionProperty: 'none',
  },
  groupInactive: {
    backgroundColor: 'color-mix(in oklab, hsl(var(--foreground)) 3.5%, transparent)',
  },
  groupActive: {
    backgroundColor: colors.trayBackground,
  },
  groupDetaching: {
    boxShadow: 'inset 0 0 0 1px hsl(var(--border))',
    backgroundColor: 'transparent',
  },
  groupMemberFocused: {
    backgroundColor: colors.trayRaised,
    backgroundImage: sheen.raised,
    boxShadow: shadow.raised,
    color: colors.label,
    transitionProperty: 'none',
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
    transitionProperty: 'none',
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
    transitionProperty: 'none',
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
    display: 'inline-flex',
    width: '16px',
    height: '16px',
    marginInlineStart: '1px',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: '4px',
    transitionProperty: 'opacity, background-color, color',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
    backgroundColor: {
      default: null,
      ':hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--muted-foreground) / 0.14)',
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
        '@media (hover: hover)': 0.65,
      },
      ':hover': {
        default: null,
        '@media (hover: hover)': 1,
      },
    },
  },
  closeVisible: {
    opacity: {
      default: 0.55,
      ':hover': {
        default: null,
        '@media (hover: hover)': 1,
      },
    },
  },
  closeIcon: {
    width: '12px',
    height: '12px',
  },
  tabGlyph: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
  },
  tabGlyphDimmed: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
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
      ':is([aria-expanded="true"])': 'hsl(var(--hover-foreground))',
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
      ':is([aria-expanded="true"])': 'hsl(var(--hover))',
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
    case 'sub-conversations':
      return <MessagesSquare {...stylex.props(styles.tabGlyphDimmed)} />;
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
    case 'board':
      return <LayoutList {...stylex.props(styles.tabGlyphDimmed)} />;
    case 'connectors':
      return <Plug {...stylex.props(styles.tabGlyphDimmed)} />;
    case 'memory':
      return <Brain {...stylex.props(styles.tabGlyphDimmed)} />;
    case 'file':
    case 'attachment':
      return tab.filePath ? (
        <FileIcon filePath={tab.filePath} {...stylex.props(styles.tabGlyph)} />
      ) : (
        <Files {...stylex.props(styles.tabGlyphDimmed)} />
      );
  }
}

const TAB_LAYOUT_TRANSITION = {
  layout: { type: 'spring', stiffness: 520, damping: 42, mass: 0.8 },
  default: { duration: 0.18, ease: [0.4, 0, 0.2, 1] },
} as const;

class SidePanelPointerSensor extends PointerSensor {
  static override activators = [
    {
      eventName: 'onPointerDown' as const,
      handler: (
        { nativeEvent: event }: ReactPointerEvent,
        { onActivation }: PointerSensorOptions
      ) => {
        if (!event.isPrimary || event.button !== 0) return false;
        if (event.target instanceof Element && event.target.closest('button')) return false;
        onActivation?.({ event });
        return true;
      },
    },
  ];
}

function dndPointerScreenPoint(event: {
  activatorEvent: Event | null;
  delta: { x: number; y: number };
}): { screenX: number; screenY: number } | undefined {
  const source = event.activatorEvent;
  if (!source || !('screenX' in source) || !('screenY' in source)) return undefined;
  const { screenX, screenY } = source as { screenX: unknown; screenY: unknown };
  if (typeof screenX !== 'number' || typeof screenY !== 'number') return undefined;
  return { screenX: screenX + event.delta.x, screenY: screenY + event.delta.y };
}

type ActiveDragState = {
  tabId: string;
  tab: SessionSidePanelTabItem;
  detachArmed: boolean;
  intent: SidePanelTabDropIntent;
  indicatorRect: { left: number; top: number; height: number } | null;
};

type CachedDragGeometry = {
  barRect: { top: number; bottom: number; height: number };
  groupRect: { left: number; right: number } | null;
  slots: SidePanelTabSlotSpan[];
  scrollLeft: number;
};

type SidePanelTabProps = {
  tab: SessionSidePanelTabItem;
  active: boolean;
  iconOnly?: boolean;
  /** Member styling inside a split group; null for a standalone tab. */
  groupRole: 'focused' | 'background' | 'idle' | null;
  draggable: boolean;
  dragging: boolean;
  detaching: boolean;
  dropTarget: boolean;
  closeTabLabel: (tabLabel: string) => string;
  openInNewWindowLabel: string;
  closeOtherTabsLabel: string;
  duplicatePanelLabel?: string;
  canDetach: boolean;
  canCloseOthers: boolean;
  registerElement: (
    tabId: string,
    element: HTMLDivElement | null,
    previousElement: HTMLDivElement | null,
    active: boolean
  ) => void;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onDetach?: () => void;
  onDuplicate?: () => void;
  onCloseOthers?: () => void;
};

function SidePanelTab({
  tab,
  active,
  iconOnly = false,
  groupRole,
  draggable,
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
}: SidePanelTabProps) {
  const busy = tab.pending || tab.disabled;
  const { listeners, setNodeRef } = useDraggable({
    id: tab.id,
    disabled: !draggable || busy,
  });
  const ownElementRef = useRef<HTMLDivElement | null>(null);
  const setTabRef = useCallback(
    (element: HTMLDivElement | null) => {
      const previousElement = ownElementRef.current;
      ownElementRef.current = element;
      setNodeRef(element);
      registerElement(tab.id, element, previousElement, active);
    },
    [active, registerElement, setNodeRef, tab.id]
  );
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
      ref={setTabRef}
      layout="position"
      layoutId={tab.id}
      role="tab"
      tabIndex={active ? 0 : -1}
      aria-selected={active}
      aria-label={tab.label}
      title={tab.label}
      {...listeners}
      draggable={tab.mentionSessionId ? true : undefined}
      // `onDragStart` on a motion element is its own pan gesture, not the native event.
      onDragStartCapture={
        tab.mentionSessionId
          ? (event) =>
              startSessionMentionDrag(event, {
                sessionId: tab.mentionSessionId!,
                title: tab.label,
                placeable: false,
              })
          : undefined
      }
      className={cn(
        stylex.props(
          stylex.defaultMarker(),
          styles.tab,
          tab.closeable ? styles.tabPadded : styles.tabCompact,
          tab.pinned && !iconOnly && styles.tabPinned,
          iconOnly && styles.tabIconOnly,
          pillStyle,
          tab.pinned && !active && styles.pinnedIdle,
          draggable && styles.tabDraggable,
          dragging && styles.tabDragging,
          detaching && styles.tabDetaching,
          dropTarget && styles.tabDropTarget,
          busy && styles.tabBusy
        ).className,
        WINDOW_DRAG_EXEMPT_CLASS
      )}
      onClick={() => {
        if (!busy) onSelect(tab.id);
      }}
      onMouseDown={(event) => {
        // Prevent native autoscroll before the middle-button auxclick fires.
        if (event.button === 1 && tab.closeable && !busy) event.preventDefault();
      }}
      onAuxClick={(event) => {
        if (event.button !== 1 || !tab.closeable || busy) return;
        event.preventDefault();
        onClose(tab.id);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (!busy) onSelect(tab.id);
        }
      }}
    >
      <span {...stylex.props(styles.iconSlot, tab.pinned && !iconOnly && styles.pinnedIcon)}>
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
      {iconOnly ? null : (
        <span
          {...stylex.props(
            styles.tabLabel,
            tab.pinned && styles.pinnedLabel,
            tab.closeable && tab.kind === 'file' && styles.monoLabel
          )}
        >
          {tab.label}
        </span>
      )}
      {tab.closeable ? (
        <button
          type="button"
          disabled={busy}
          {...stylex.props(styles.closeButton, active ? styles.closeVisible : styles.closeInactive)}
          aria-label={closeTabLabel(tab.label)}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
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
      <ContextMenu.Trigger render={tabNode} />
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

type SidePanelTabStripProps = Omit<
  SessionSidePanelTabBarProps,
  'scopeKey' | 'addPanelLabel' | 'moreSlot' | 'endSlot' | 'className' | 'xstyle'
> & {
  barRef: RefObject<HTMLDivElement | null>;
};

function SidePanelTabStrip({
  barRef,
  tabs: allTabs,
  activeTabId,
  availablePanels = [],
  onTabSelect,
  onTabClose,
  onPanelOpen = () => undefined,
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
}: SidePanelTabStripProps) {
  const pinnedTabs = useMemo(() => allTabs.filter((tab) => tab.pinned), [allTabs]);
  const tabs = useMemo(() => allTabs.filter((tab) => !tab.pinned), [allTabs]);
  const layoutGroupId = useId();
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
  }, []);
  const tabElementsRef = useRef(new Map<string, HTMLDivElement>());
  const lastScrolledActiveTabIdRef = useRef<string | null>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const viewportRef = useHorizontalWheelScroll();
  const scrollViewportElementRef = useRef<HTMLDivElement | null>(null);
  const [scrollViewportNode, setScrollViewportNode] = useState<HTMLDivElement | null>(null);
  const [scrollFade, setScrollFade] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });
  const setScrollViewportRef = useCallback(
    (element: HTMLDivElement | null) => {
      scrollViewportElementRef.current = element;
      setScrollViewportNode(element);
      viewportRef(element);
    },
    [viewportRef]
  );

  useEffect(() => {
    const viewport = scrollViewportNode;
    if (!viewport) {
      setScrollFade((prev) => (prev.left || prev.right ? { left: false, right: false } : prev));
      return;
    }
    const updateFade = () => {
      const maxScroll = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      const nextLeft = viewport.scrollLeft > 2;
      const nextRight = maxScroll - viewport.scrollLeft > 2;
      setScrollFade((prev) =>
        prev.left === nextLeft && prev.right === nextRight
          ? prev
          : { left: nextLeft, right: nextRight }
      );
    };
    updateFade();
    viewport.addEventListener('scroll', updateFade, { passive: true });
    const stopViewportResize = observeResizeOnAnimationFrame(viewport, updateFade);
    const stopContentResize = viewport.firstElementChild
      ? observeResizeOnAnimationFrame(viewport.firstElementChild, updateFade)
      : null;
    return () => {
      viewport.removeEventListener('scroll', updateFade);
      stopViewportResize();
      stopContentResize?.();
    };
  }, [scrollViewportNode]);
  const pressStartTimeRef = useRef(0);
  const dragPointerRef = useRef({ x: 0, y: 0 });
  const dragGhostRef = useRef<HTMLDivElement | null>(null);
  const dragGeometryRef = useRef<CachedDragGeometry | null>(null);
  const [drag, setDrag] = useState<ActiveDragState | null>(null);

  if (activeTabId === null) {
    lastScrolledActiveTabIdRef.current = null;
  }

  const effectiveSplit = getEffectiveSidePanelTabSplit(
    split,
    tabs.map((tab) => tab.id)
  );
  const splittableTabCount = tabs.filter((tab) => isSplittableSidePanelKind(tab.kind)).length;
  const splitEnabled = Boolean(onTabsSplit && onTabUnsplit) && splittableTabCount >= 2;
  const reorderEnabled = Boolean(onTabReorder) && tabs.length > 1;
  const detachEnabled = Boolean(onTabDetach);
  const canDragAnyTab = reorderEnabled || detachEnabled;

  // Map visual slots in display order (each split group counts as one visual slot).
  const visualSlots = useMemo(
    () => groupSidePanelVisualSlots(tabs, (tab) => tab.id, effectiveSplit),
    [effectiveSplit, tabs]
  );

  const registerElement = useCallback(
    (
      tabId: string,
      element: HTMLDivElement | null,
      previousElement: HTMLDivElement | null,
      active: boolean
    ) => {
      if (element) {
        tabElementsRef.current.set(tabId, element);
      } else if (
        previousElement === null ||
        tabElementsRef.current.get(tabId) === previousElement
      ) {
        tabElementsRef.current.delete(tabId);
      }
      if (active && element && lastScrolledActiveTabIdRef.current !== tabId) {
        lastScrolledActiveTabIdRef.current = tabId;
        element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    },
    []
  );

  const measureSlots = (): SidePanelTabSlotSpan[] => {
    const spans: SidePanelTabSlotSpan[] = [];
    for (const slot of visualSlots) {
      if (slot.kind === 'split') {
        const rect = groupRef.current?.getBoundingClientRect();
        if (rect) {
          spans.push({
            slotKind: 'split-group',
            id: slot.split[0],
            split: slot.split,
            left: rect.left,
            right: rect.right,
          });
        }
      } else {
        const rect = tabElementsRef.current.get(slot.item.id)?.getBoundingClientRect();
        if (rect) {
          spans.push({
            slotKind: 'single',
            id: slot.item.id,
            kind: slot.item.kind,
            left: rect.left,
            right: rect.right,
          });
        }
      }
    }
    return spans;
  };

  const captureDragGeometry = (): CachedDragGeometry => {
    const rawBar = barRef.current?.getBoundingClientRect();
    const rawGroup = groupRef.current?.getBoundingClientRect();
    return {
      barRect: rawBar
        ? { top: rawBar.top, bottom: rawBar.bottom, height: rawBar.height }
        : { top: 0, bottom: 40, height: 40 },
      groupRect: rawGroup ? { left: rawGroup.left, right: rawGroup.right } : null,
      slots: measureSlots(),
      scrollLeft: scrollViewportElementRef.current?.scrollLeft ?? 0,
    };
  };

  const computeDropIndicator = (
    intent: SidePanelTabDropIntent,
    geometry: CachedDragGeometry
  ): { left: number; top: number; height: number } | null => {
    if (
      !intent ||
      (intent.kind !== 'reorder' &&
        (intent.kind !== 'unsplit' || intent.targetSlotIndex === undefined))
    ) {
      return null;
    }
    const { slots, barRect } = geometry;
    if (slots.length === 0) return null;
    const targetIndex = intent.targetSlotIndex!;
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
    detachArmed: boolean,
    geometry: CachedDragGeometry
  ): {
    intent: SidePanelTabDropIntent;
    indicatorRect: { left: number; top: number; height: number } | null;
  } => {
    const intent = resolveSidePanelDropIntent({
      draggedTabId: tab.id,
      draggedKind: tab.kind,
      pointerX,
      pointerY,
      barRect: { top: geometry.barRect.top, bottom: geometry.barRect.bottom },
      viewport: {
        width: typeof window !== 'undefined' ? window.innerWidth : 100_000,
        height: typeof window !== 'undefined' ? window.innerHeight : 100_000,
      },
      detachable: detachEnabled && isDetachableSidePanelKind(tab.kind),
      detachArmed,
      splitEnabled,
      reorderEnabled,
      split: effectiveSplit,
      slots: geometry.slots,
      group: geometry.groupRect,
    });
    return {
      intent,
      indicatorRect: computeDropIndicator(intent, geometry),
    };
  };

  const getActiveDragGeometry = (): CachedDragGeometry => {
    const currentScrollLeft = scrollViewportElementRef.current?.scrollLeft ?? 0;
    const cached = dragGeometryRef.current;
    if (cached && cached.scrollLeft === currentScrollLeft) return cached;
    const fresh = captureDragGeometry();
    dragGeometryRef.current = fresh;
    return fresh;
  };

  const sensors = useSensors(
    useSensor(SidePanelPointerSensor, {
      activationConstraint: { distance: DRAG_ACTIVATION_DISTANCE_PX },
      onActivation: () => {
        pressStartTimeRef.current = performance.now();
      },
    })
  );

  const handleDragStart = (event: DragStartEvent) => {
    const tabId = String(event.active.id);
    const tab = tabs.find((candidate) => candidate.id === tabId);
    if (!tab) return;
    const point = dndPointerPoint({ activatorEvent: event.activatorEvent, delta: { x: 0, y: 0 } });
    const clientX = point?.x ?? 0;
    const clientY = point?.y ?? 0;
    dragPointerRef.current = { x: clientX, y: clientY };
    const geometry = captureDragGeometry();
    dragGeometryRef.current = geometry;
    const detachArmed =
      detachEnabled &&
      isDetachableSidePanelKind(tab.kind) &&
      performance.now() - pressStartTimeRef.current >= LONG_PRESS_DETACH_MS;
    const { intent, indicatorRect } = resolveIntentAt(tab, clientX, clientY, detachArmed, geometry);
    setDrag({
      tabId: tab.id,
      tab,
      detachArmed,
      intent,
      indicatorRect,
    });
  };

  const handleDragMove = (event: DragMoveEvent) => {
    const tabId = String(event.active.id);
    const tab = drag?.tabId === tabId ? drag.tab : tabs.find((candidate) => candidate.id === tabId);
    if (!tab) return;
    const point = dndPointerPoint(event);
    if (!point) return;
    dragPointerRef.current = point;
    if (dragGhostRef.current) {
      dragGhostRef.current.style.transform = `translate3d(${Math.round(point.x + 12)}px, ${Math.round(point.y - 16)}px, 0)`;
    }
    const detachArmed = drag?.tabId === tabId ? drag.detachArmed : false;
    const geometry = getActiveDragGeometry();
    const { intent, indicatorRect } = resolveIntentAt(tab, point.x, point.y, detachArmed, geometry);
    setDrag((prev) => {
      if (
        prev &&
        prev.tabId === tab.id &&
        prev.detachArmed === detachArmed &&
        isSameDropIntent(prev.intent, intent)
      ) {
        return prev;
      }
      return {
        tabId: tab.id,
        tab,
        detachArmed,
        intent,
        indicatorRect,
      };
    });
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const tabId = String(event.active.id);
    const tab = drag?.tabId === tabId ? drag.tab : tabs.find((candidate) => candidate.id === tabId);
    const detachArmed = drag?.tabId === tabId ? drag.detachArmed : false;
    const geometry = getActiveDragGeometry();
    dragGeometryRef.current = null;
    setDrag(null);
    if (!tab) return;
    const point = dndPointerPoint(event);
    if (!point) return;
    const { intent } = resolveIntentAt(tab, point.x, point.y, detachArmed, geometry);
    if (!intent) return;
    switch (intent.kind) {
      case 'detach':
        onTabDetach?.(intent.tabId, dndPointerScreenPoint(event));
        break;
      case 'split':
        onTabsSplit?.(intent.split, tab.id);
        break;
      case 'unsplit':
        onTabUnsplit?.(intent.tabId, intent.targetSlotIndex);
        break;
      case 'reorder':
        onTabReorder?.(intent.tabId, intent.targetSlotIndex);
        break;
    }
  };

  const handleDragCancel = () => {
    dragGeometryRef.current = null;
    setDrag(null);
  };

  const dropIntent = drag?.intent ?? null;
  const dropTargetId =
    drag &&
    dropIntent?.kind === 'split' &&
    (!effectiveSplit || (effectiveSplit[0] !== drag.tabId && effectiveSplit[1] !== drag.tabId))
      ? dropIntent.split.find((id) => id !== drag.tabId)
      : undefined;

  const getTabProps = (tab: SessionSidePanelTabItem): Omit<SidePanelTabProps, 'groupRole'> => {
    const active = tab.id === activeTabId;
    const isDraggable =
      !tab.pending &&
      !tab.disabled &&
      (canDragAnyTab || (splitEnabled && isSplittableSidePanelKind(tab.kind)));
    const isThisDragging = drag?.tabId === tab.id;
    const isThisDetaching = isThisDragging && dropIntent?.kind === 'detach';
    const optionForKind = availablePanels.find((panel) => panel.kind === tab.kind);
    const canDuplicate =
      isMultiInstanceSidePanelKind(tab.kind) && Boolean(optionForKind && onPanelOpen);
    return {
      tab,
      active,
      draggable: isDraggable,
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
      registerElement,
      onSelect: onTabSelect,
      onClose: onTabClose,
      onDetach: onTabDetach ? () => onTabDetach(tab.id) : undefined,
      onDuplicate: canDuplicate && optionForKind ? () => onPanelOpen(optionForKind.id) : undefined,
      onCloseOthers: onCloseOtherTabs ? () => onCloseOtherTabs(tab.id) : undefined,
    };
  };

  return (
    <>
      {pinnedTabs.length > 0 ? (
        <div
          role="tablist"
          {...stylex.props(styles.pinnedList, tabs.length === 0 && styles.pinnedListFlex)}
        >
          {pinnedTabs.map((tab) => (
            <SidePanelTab
              key={tab.id}
              {...getTabProps(tab)}
              draggable={false}
              iconOnly={tabs.length > 0}
              groupRole={null}
            />
          ))}
        </div>
      ) : null}
      {tabs.length > 0 || pinnedTabs.length === 0 ? (
        <ScrollArea
          axis="horizontal"
          compact
          viewportRef={setScrollViewportRef}
          viewportXstyle={
            scrollFade.left && scrollFade.right
              ? styles.viewportFadeBoth
              : scrollFade.right
                ? styles.viewportFadeRight
                : scrollFade.left
                  ? styles.viewportFadeLeft
                  : undefined
          }
          contentStyle={{ minWidth: '100%', width: 'max-content', height: '100%' }}
          className={stylex.props(styles.viewport).className}
          // The strip sits in the window drag region; Electron hands pointer
          // events over a drag region to the OS, so the track would never see
          // hover or a press and could not be dragged.
          scrollbarClassName={WINDOW_DRAG_EXEMPT_CLASS}
        >
          <DndContext
            sensors={sensors}
            onDragStart={handleDragStart}
            onDragMove={handleDragMove}
            onDragEnd={handleDragEnd}
            onDragCancel={handleDragCancel}
          >
            <MotionConfig reducedMotion="user" transition={TAB_LAYOUT_TRANSITION}>
              <LayoutGroup id={layoutGroupId}>
                <div
                  role="tablist"
                  data-lody-side-panel-tab-list="true"
                  {...stylex.props(styles.tabList)}
                >
                  {visualSlots.map((slot) => {
                    if (slot.kind === 'split') {
                      const groupActive = slot.items.some((member) => member.id === activeTabId);
                      return (
                        <motion.div
                          key="split-group"
                          ref={groupRef}
                          role="group"
                          layout="position"
                          initial={mountedRef.current ? { opacity: 0.6, scale: 0.96 } : false}
                          animate={{ opacity: 1, scale: 1 }}
                          data-side-panel-tab-split=""
                          {...stylex.props(
                            styles.group,
                            groupActive ? styles.groupActive : styles.groupInactive,
                            dropIntent?.kind === 'unsplit' && styles.groupDetaching
                          )}
                        >
                          {slot.items.map((member) => (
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
                      <SidePanelTab
                        key={slot.item.id}
                        {...getTabProps(slot.item)}
                        groupRole={null}
                      />
                    );
                  })}
                </div>
              </LayoutGroup>
            </MotionConfig>
          </DndContext>
        </ScrollArea>
      ) : null}
      {drag && drag.indicatorRect && typeof document !== 'undefined'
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
      {drag && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={dragGhostRef}
              data-side-panel-drag-ghost=""
              {...stylex.props(
                styles.dragGhost,
                dropIntent?.kind === 'detach' && styles.dragGhostDetaching
              )}
              style={{
                transform: `translate3d(${Math.round(dragPointerRef.current.x + 12)}px, ${Math.round(dragPointerRef.current.y - 16)}px, 0)`,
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
    </>
  );
}

export const SessionSidePanelTabBar = memo(function SessionSidePanelTabBar({
  scopeKey,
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
  const barRef = useRef<HTMLDivElement | null>(null);
  const containerStyleProps = stylex.props(styles.container, windowDragStyle, xstyle);

  return (
    <div
      ref={barRef}
      className={cn(containerStyleProps.className, className)}
      style={containerStyleProps.style}
    >
      <SidePanelTabStrip
        key={scopeKey}
        barRef={barRef}
        tabs={tabs}
        activeTabId={activeTabId}
        availablePanels={availablePanels}
        onTabSelect={onTabSelect}
        onTabClose={onTabClose}
        onPanelOpen={onPanelOpen}
        closeTabLabel={closeTabLabel}
        onTabReorder={onTabReorder}
        onTabDetach={onTabDetach}
        onCloseOtherTabs={onCloseOtherTabs}
        split={split}
        onTabsSplit={onTabsSplit}
        onTabUnsplit={onTabUnsplit}
        detachHintLabel={detachHintLabel}
        openInNewWindowLabel={openInNewWindowLabel}
        closeOtherTabsLabel={closeOtherTabsLabel}
        duplicatePanelLabel={duplicatePanelLabel}
      />
      {moreSlot ? (
        <div className={cn(stylex.props(styles.slot).className, WINDOW_DRAG_EXEMPT_CLASS)}>
          {moreSlot}
        </div>
      ) : null}
      {availablePanels.length > 0 ? (
        <Menu.Root>
          <Menu.Trigger
            render={
              <button
                type="button"
                aria-label={addPanelLabel}
                className={cn(stylex.props(styles.addButton).className, WINDOW_DRAG_EXEMPT_CLASS)}
              />
            }
          >
            <Plus {...stylex.props(styles.addGlyph)} />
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
      ) : null}
      {endSlot ? (
        <div className={cn(stylex.props(styles.slot).className, WINDOW_DRAG_EXEMPT_CLASS)}>
          {endSlot}
        </div>
      ) : null}
    </div>
  );
});
