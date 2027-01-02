import { NativePluginRow } from '../plugins/shell-surfaces';
import { isElectronRenderer } from '@/lib/electron';
import { openSessionOnModifiedClick } from '@/lib/desktop-window';
import { SessionWindowMenuItem } from './session-window-menu-item';
import { cn } from '@lody/views/lib/cn';
import * as stylex from '@stylexjs/stylex';
import { SIDEBAR_ROW_LINE_CLASS, sidebarSurface } from './sidebar-surface';
import { themeColors } from '../style/theme-colors.stylex';
import { sidebar } from './sidebar.tokens.stylex';
import { sidebarSectionHeaderMarker } from './sidebar-section-markers.stylex';
import {
  SidebarSectionMenu,
  SidebarSectionReadItem,
  type MarkSectionRead,
} from './sidebar-section-menu';
import { SessionRowPinSectionSubmenu, type SidebarPinSectionMenu } from './pin-section-menu';
import { themeDuration, themeEasing, themeRadius, themeSpace } from '../style/theme-scale.stylex';
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  CustomSnoozeDialog,
  SessionRowSnoozeSubmenu,
  type CustomSnoozeDialogTarget,
} from './sidebar-status-snooze-dialog';
import {
  Archive,
  Bot,
  CheckCircle2,
  Trash2,
  ChevronDown,
  GitBranch,
  GitPullRequest,
  GripVertical,
  Link2,
  LockKeyhole,
  MailOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Users,
  Folders,
  MoreHorizontal,
  SquarePen,
} from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { ContextMenu, Tooltip } from '@/ui/armed-overlays';
import {
  DEFAULT_GITLAB_BASE_URL,
  parsePullRequestUrl,
  type GitHostKind,
  type LocalProjectHistoryProvider,
  type MachineId,
  type PrDisplayStatus,
  type PrStatus,
  type SessionHistoryBackendKind,
  type SessionId,
  type SessionPullRequestCiState,
  type SessionPullRequestReadiness,
} from '@lody/shared';
import type { SessionRepoNavigationTarget } from '@/lib/session-repo';
import {
  ONLY_CHATS_KEY,
  sidebarCollapsedOpenedBySessionsAtom,
  sidebarRevealedRowsAtom,
  toggleSidebarCollapsedOpenedBySessionAtom,
} from '@/atoms/focus-layer';
import { sidebarShowBranchNamesAtom } from '@/atoms/sidebar-state';
import {
  buildOpenedBySessionTree,
  countOpenedByTreeRoots,
  hasOpenedByTreeNesting,
  normalizeSessionRowId,
  pinnedFirstRootRank,
  resolveSidebarRowOpenerRootId,
  resolveSidebarRowParentId,
  sidebarRowHasUnreadMessages,
  type OpenedBySessionTreeNode,
} from '@/lib/session-opened-by-tree';
import { startSessionMentionDrag } from '@/lib/session-mention-drag';
import { recordPinnedDragOrigin } from '@/lib/pinned-drop-settle';
import { SwipeActionRow } from '@/components/shared/swipe-action-row';
import { useIsMobile } from '@/hooks/use-mobile';
import { useStableNow } from '@/hooks/use-stable-now';
import { formatCompactRelativeTime, type RelativeTimeValue } from '@/lib/format-relative-time';
import {
  RemoteRepoIcon,
  SessionPrIcon,
  SessionRowAuthorAvatar,
  SessionRowLeadingSlot,
  SessionRowMenuButton,
  SidebarRowActionButton,
  SidebarRowArchiveButton,
  SidebarRowEndSlot,
  SessionMergeablePill,
  SessionOpenedByTreeRow,
  SessionRowOpenedByMenuItems,
  SessionRowParentMenuItems,
  SidebarListSkeleton,
  SidebarShowMoreButton,
  buildFoldedChildrenActivityMap,
  buildSessionRowOpenedByTreeSlot,
  SIDEBAR_HOVER_ACTION_CLASS,
  SIDEBAR_MENU_TRIGGER_OPEN_CLASS,
  SIDEBAR_ROW_LIST_CLASS,
  SIDEBAR_GROUP_LABEL_CLASS,
  SIDEBAR_STICKY_SECTION_HEADER_CLASS,
  SIDEBAR_STICKY_SUBSECTION_HEADER_CLASS,
  SIDEBAR_ROW_TEXT_CLASS,
  SIDEBAR_CAPTION_TEXT_CLASS,
  SidebarSessionMetaLine,
  SIDEBAR_GROUP_LABEL_COLOR_CLASS,
  SidebarGroupActivityMark,
  SidebarSectionHeaderEnd,
  SIDEBAR_UNSENT_TITLE_CLASS,
  summarizeSidebarGroupActivity,
  type SidebarGroupActivity,
  useSessionUnsentNewConversation,
} from '@/components/sidebar-row-shared';
import { sessionSendStatesAtom } from '@/atoms/session-send-status';
import { SessionInfoHoverCard } from '@/components/session-info-hover-card';
import type { SessionSharingState } from '@/lib/session-sharing';
import {
  RenameSessionDialog,
  type RenameSessionDialogTarget,
} from '@/components/sessions/rename-session-dialog';
import {
  detachSessionParentWithToast,
  useOpenParentConversationPicker,
} from '@/components/sessions/parent-conversation-picker-dialog';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { preloadSessionDetail } from '@/components/session-detail-code';
import { copyTextToClipboard } from '@/lib/clipboard';
import { sidebarRowPropsEqual } from '@/lib/sidebar-row-identity';

export type { PrDisplayStatus, PrStatus };

/**
 * The parts of a session row that were Tailwind. The row's own box, ink and
 * fills come from `sidebarSurface`; these are the pieces around it.
 */
const GROUP_HOVER = ':is(:where(.group):hover *)';
const rowStyles = stylex.create({
  treeGroup: {
    display: 'flex',
    minWidth: 0,
    flexDirection: 'column',
    gap: '1px',
    contentVisibility: 'auto',
    containIntrinsicBlockSize: 'auto 56px',
  },
  rowContentVisibilitySnug: {
    contentVisibility: 'auto',
    containIntrinsicBlockSize: 'auto 28px',
  },
  rowContentVisibilityTall: {
    contentVisibility: 'auto',
    containIntrinsicBlockSize: 'auto 46px',
  },
  treeGroupGutter: { position: 'relative', paddingBottom: '1px', marginBottom: '-1px' },
  swipeRoot: { borderRadius: 'var(--radius-md)' },
  swipeContent: { backgroundColor: 'hsl(var(--sidebar) / 1)' },
  projectFolderDesktop: {
    opacity: { default: 1, '@media (hover: hover)': { [GROUP_HOVER]: 0 } },
  },
  projectChevronDesktop: {
    opacity: { default: 0, '@media (hover: hover)': { [GROUP_HOVER]: 1 } },
  },
  anchorFocus: {
    boxShadow: {
      default: null,
      ':has(a:focus-visible)':
        'inset 0 0 0 1px color-mix(in oklab, hsl(var(--sidebar-ring) / 1) 40%, transparent)',
    },
  },
  groupLabelHover: {
    color: {
      default: 'color-mix(in oklab, hsl(var(--sidebar-foreground-muted) / 1) 80%, transparent)',
      ':hover': 'hsl(var(--sidebar-foreground) / 1)',
    },
  },
  groupLabelInk: {
    color: 'color-mix(in oklab, hsl(var(--sidebar-foreground-muted) / 1) 80%, transparent)',
  },
  // Project-group declarations keep element-local app variables, including scoped themes.
  projectHeader: {
    position: 'relative',
    width: '100%',
    borderRadius: 'var(--radius-md)',
    paddingInline: 'calc(var(--spacing) * 2)',
    paddingBlock: 'calc(var(--spacing) * 1)',
    textAlign: 'left',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    display: 'flex',
    minWidth: 0,
    flex: '1',
    userSelect: 'none',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 2)',
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: 'var(--default-transition-duration)',
    transitionTimingFunction: 'var(--default-transition-timing-function)',
  },
  projectHeaderPlain: {
    backgroundColor: 'transparent',
    color: 'hsl(var(--sidebar-row-foreground) / 1)',
  },
  projectHeaderInteractive: {
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': 'hsl(var(--sidebar-hover) / 1)' },
      ':is([data-menu-open])': 'hsl(var(--sidebar-hover) / 1)',
    },
    color: {
      default: 'hsl(var(--sidebar-row-foreground) / 1)',
      '@media (hover: hover)': { ':hover': 'hsl(var(--sidebar-hover-foreground) / 1)' },
      ':is([data-menu-open])': 'hsl(var(--sidebar-hover-foreground) / 1)',
    },
  },
  projectHeaderSelected: {
    borderColor: 'color-mix(in oklab, hsl(var(--sidebar-ring) / 1) 30%, transparent)',
    backgroundColor: {
      default: 'hsl(var(--sidebar-selection) / 1)',
      '@media (hover: hover)': { ':hover': 'hsl(var(--sidebar-selection) / 1)' },
    },
    color: 'hsl(var(--sidebar-selection-foreground) / 1)',
  },
  projectToggle: {
    position: 'relative',
    marginRight: 'calc(var(--spacing) * -1.5)',
    display: 'flex',
    height: 'calc(var(--spacing) * 5)',
    width: 'calc(var(--spacing) * 5)',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  projectGlyph: {
    position: 'absolute',
    left: 0,
    top: '50%',
    height: 'calc(var(--spacing) * 4)',
    width: 'calc(var(--spacing) * 4)',
    translate: '0 calc(calc(1 / 2 * 100%) * -1)',
    color: 'currentcolor',
    transitionProperty: 'opacity',
    transitionDuration: '100ms',
    transitionTimingFunction: 'var(--default-transition-timing-function)',
  },
  projectChevron: { transitionProperty: 'opacity,translate,scale,rotate' },
  projectChevronCollapsed: { rotate: 'calc(90deg * -1)' },
  projectChevronOpen: { rotate: '0deg' },
  projectGlyphVisible: { opacity: 1 },
  projectLabel: {
    minWidth: 0,
    flex: '1',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    textAlign: 'left',
  },
  projectControls: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 0.5)',
  },
  projectSmallGlyph: { height: 'calc(var(--spacing) * 3.5)', width: 'calc(var(--spacing) * 3.5)' },
  projectHeaderWrap: { display: 'flex', alignItems: 'center' },
  projectHeaderAction: { marginRight: 'calc(var(--spacing) * 2)', flexShrink: 0 },
  projectDragHandle: { cursor: { default: 'grab', ':active': 'grabbing' }, touchAction: 'none' },
  projectSortable: {
    width: '100%',
    marginBottom: { default: 'calc(var(--spacing) * 0.5)', ':last-child': 0 },
  },
  projectDragging: { zIndex: 10, opacity: 0.6 },
  rowBox: { position: 'relative', width: '100%', textAlign: 'left' },
  pointer: { cursor: 'pointer' },
  defaultCursor: { cursor: 'default' },
  muted: { color: themeColors.mutedForeground },
  fullWidth: { width: '100%' },
  dragging: { opacity: 0.6 },
  spacer: { flex: '1 1 0%' },
  groupSpacing: { marginBottom: { default: themeSpace[3], ':last-child': 0 } },
  groupSpacingCollapsed: { marginBottom: { default: themeSpace[1], ':last-child': 0 } },
  projectGroupSpacing: { marginBottom: { default: themeSpace[0.5], ':last-child': 0 } },
  hidden: { opacity: 0 },
  groupFade: {
    opacity: {
      default: 1,
      '@media (hover: hover)': {
        [stylex.when.ancestor(':is([data-session-list-group]):hover')]: 0,
      },
    },
  },
  groupGlyphReveal: {
    opacity: {
      default: 0,
      '@media (hover: hover)': {
        [stylex.when.ancestor(':is([data-session-list-group]):hover')]: 1,
      },
    },
  },
  groupControlReveal: {
    opacity: {
      default: 0,
      '@media (hover: hover)': {
        [stylex.when.ancestor(':is([data-session-list-group]):hover')]: 1,
      },
    },
    pointerEvents: {
      default: 'none',
      '@media (hover: hover)': {
        [stylex.when.ancestor(':is([data-session-list-group]):hover')]: 'auto',
      },
    },
  },
  /** The relative time at the row's end. */
  time: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: themeSpace[1],
  },
  timeValue: { userSelect: 'none', fontVariantNumeric: 'tabular-nums' },
  /** The title's clip box: the marquee measures against it. */
  titleClip: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
  },
  title: {
    display: 'block',
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 400,
  },
  /** The leading slot's box, when the row is two lines. */
  lineBox: { display: 'flex', flexShrink: 0, alignItems: 'center' },
  /** The stretched link that covers the row. */
  anchor: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 10,
    borderRadius: themeRadius.md,
    boxShadow: { default: null, ':focus-visible': 'none' },
  },
  /** The row's body: the title, and under it the meta line. */
  rowContent: { display: 'flex', minWidth: 0 },
  rowContentTop: { alignItems: 'flex-start' },
  rowContentCenter: { alignItems: 'center' },
  rowContentMobile: { gap: themeSpace[1.5] },
  rowContentDesktop: { gap: themeSpace[2] },
  metaColumn: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    flexDirection: 'column',
    gap: themeSpace[1],
  },
  /** Without a meta line the column is only a wrapper: it must not make a box. */
  contents: { display: 'contents' },
  /** The title's own row. */
  titleRow: { display: 'flex', alignItems: 'center', gap: themeSpace[1] },
  pin: {
    width: themeSpace[3],
    height: themeSpace[3],
    flexShrink: 0,
    color: 'hsl(var(--sidebar-foreground-muted) / 0.8)',
  },
  /** The row's end slot: the time and the leading slot's companions. */
  endRow: { display: 'flex', alignItems: 'center', gap: themeSpace[1.5] },
  /** The end slot that carries the row's own metrics. */
  endRowMeta: {
    display: 'flex',
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[1.5],
    fontVariantNumeric: 'tabular-nums',
    color: 'hsl(var(--sidebar-foreground-muted) / 0.8)',
  },
  /** The end slot escapes the stretched link so its own pointer events fire. */
  endRowRaised: { position: 'relative', zIndex: 20 },
  archiveIcon: { width: themeSpace[4], height: themeSpace[4] },
  archiveAction: {
    backgroundColor: themeColors.sidebarHover,
    color: themeColors.sidebarHoverForeground,
  },
  /** A group: the label row and the conversations under it. */
  groupStack: { display: 'flex', flexDirection: 'column', gap: themeSpace[0.5] },
  groupStackTop: { marginTop: { default: themeSpace[1], ':first-child': 0 } },
  groupRow: { display: 'flex', alignItems: 'center' },
  groupRowLabel: { height: sidebar.sectionHeaderHeight },
  groupRowSection: { height: themeSpace[7] },
  groupHeader: {
    position: 'relative',
    display: 'flex',
    width: '100%',
    userSelect: 'none',
    alignItems: 'center',
    textAlign: 'left',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    transitionProperty:
      'color, background-color, border-color, text-decoration-color, fill, stroke',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  groupHeaderLabel: { height: sidebar.sectionHeaderHeight, gap: themeSpace[1.5] },
  groupHeaderSectionMobile: { height: themeSpace[7], gap: themeSpace[1] },
  groupHeaderSectionDesktop: { height: themeSpace[7], gap: themeSpace[0.5] },
  /** The active group: the pointer's cursor and the ring's edge. */
  groupHeaderActive: {
    cursor: 'pointer',
    borderColor: 'hsl(var(--sidebar-ring) / 0.3)',
  },
  groupHeaderPointer: { cursor: 'pointer' },
  groupHeaderDefault: { cursor: 'default' },
  groupToggle: {
    position: 'relative',
    display: 'flex',
    height: themeSpace[5],
    width: themeSpace[5],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** The group's own mark, left-anchored on the toggle's centre line. */
  groupMark: {
    position: 'absolute',
    left: 0,
    top: '50%',
    translate: '0 -50%',
    width: themeSpace[4],
    height: themeSpace[4],
    transitionProperty: 'opacity',
    transitionDuration: themeDuration[100],
    transitionTimingFunction: themeEasing['in-out'],
  },
  /** The chevron on the toggle, with the same left anchor. */
  groupChevron: {
    position: 'absolute',
    left: 0,
    top: '50%',
    translate: '0 -50%',
    width: themeSpace[4],
    height: themeSpace[4],
    transitionProperty: 'opacity, translate, scale, rotate',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing.out,
  },
  groupChevronCollapsed: { rotate: '-90deg' },
  groupChevronOpen: { rotate: '0deg' },
  /** The trailing chevron of a group that has no mark of its own. */
  groupChevronTrailing: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: 'currentcolor',
    transitionProperty: 'opacity, translate, scale, rotate',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing.out,
  },
  groupName: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    textAlign: 'left',
  },
  /** The group's new-session button, revealed on hover. */
  groupNewButton: {
    marginLeft: 'auto',
    display: 'inline-flex',
    height: themeSpace[6],
    width: themeSpace[6],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.sm,
    transitionProperty: 'opacity, background-color, color',
    transitionDuration: themeDuration[100],
    transitionTimingFunction: themeEasing['in-out'],
    opacity: 0,
    pointerEvents: 'none',
    backgroundColor: { default: 'transparent', ':hover': themeColors.sidebarHover },
    color: {
      default: 'hsl(var(--sidebar-foreground-muted) / 0.8)',
      ':hover': themeColors.sidebarHoverForeground,
    },
    // The Tailwind `focus-visible:ring-2 focus-visible:ring-sidebar-ring/40`
    // this button used to carry declared a full box-shadow in the utilities
    // layer, which erased the app's global inset focus ring, and the app
    // forces Tailwind's own ring transparent — so the button showed NO focus
    // indicator of its own. Keep that: no resting shadow, and no focus
    // shadow.
    boxShadow: { default: null, ':focus-visible': 'none' },
  },
  /** The group's trailing slot. */
  groupAction: { marginRight: themeSpace[2], flexShrink: 0 },
  /** A row's own hairline edge: a transparent border that a focus ring can
      replace without moving anything. */
  rowBorder: {
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
  },
  smallGlyph: { width: themeSpace[3.5], height: themeSpace[3.5] },
  /** The drag handle's own box. */
  dragHandle: {
    display: 'inline-flex',
    height: themeSpace[6],
    width: themeSpace[6],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.sm,
    transitionProperty: 'opacity, background-color, color',
    transitionDuration: themeDuration[100],
    transitionTimingFunction: themeEasing['in-out'],
    opacity: 0,
    pointerEvents: 'none',
    backgroundColor: { default: 'transparent', ':hover': themeColors.sidebarHover },
    color: {
      default: 'hsl(var(--sidebar-foreground-muted) / 0.8)',
      ':hover': themeColors.sidebarHoverForeground,
    },
    cursor: { default: 'grab', ':active': 'grabbing' },
    // The Tailwind `focus-visible:ring-2 focus-visible:ring-sidebar-ring/40`
    // this handle used to carry declared a full box-shadow in the utilities
    // layer, which erased the app's global inset focus ring, and the app
    // forces Tailwind's own ring transparent — so the handle showed NO focus
    // indicator of its own. Keep that: no resting shadow, and no focus
    // shadow.
    boxShadow: { default: null, ':focus-visible': 'none' },
  },
  /** A list's own column: the header action sits above the rows. */
  listStack: { display: 'flex', flexDirection: 'column' },
  listHeader: {
    display: 'flex',
    height: themeSpace[7],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'flex-end',
    paddingRight: themeSpace[2],
  },
});

export type SessionListRowOwner = {
  name?: string | null;
  image?: string | null;
};

export type SessionListRow = {
  sessionId: string;
  title: string;
  /**
   * PRECISE opener: the Session that created/opened this one
   * (`SessionMeta.openedBySessionId`). Presentation-only provenance; it is NOT
   * `parentSessionId` and must never be treated as one. Drives "Go to Opener
   * Session", so it keeps pointing at the exact opener even when that opener is
   * a child Tab with no sidebar row. Navigation pairs it with
   * `openedByRowSessionId` to open the root route and restore this exact Tab.
   * See `@/lib/session-opened-by-tree`.
   */
  openedBySessionId?: string | null;
  /**
   * Root route id for creation provenance (`openedBySessionId`), preserved even
   * after `parentConversationId` detaches or reparents the conversation.
   */
  openerRootSessionId?: string | null;
  /**
   * Sidebar row this one nests under — respects explicit `parentConversationId`
   * (`null` detaches as standalone, string attaches to that root), falling back
   * to the opener's root Session when `parentConversationId` is omitted.
   */
  openedByRowSessionId?: string | null;
  /** Machine the session runs on; the sidebar resolves it to `machineName`. */
  machineId?: MachineId;
  /** Resolved machine display name, surfaced in the desktop hover info card. */
  machineName?: string | null;
  historyBackend?: SessionHistoryBackendKind;
  repoFullName?: string | null;
  repoProvider?: GitHostKind | null;
  repoBaseUrl?: string | null;
  branchName: string;
  prUrl?: string | null;
  prNumber?: number | null;
  prStatus?: PrDisplayStatus | null;
  prCiState?: SessionPullRequestCiState | null;
  prReadiness?: SessionPullRequestReadiness | null;
  latestMessageAt: Date | number | string;
  addedLines: number;
  deletedLines: number;
  isWorking: boolean;
  hasUnreadMessages: boolean;
  isOffline: boolean;
  isWaitingPermission: boolean;
  /** The latest turn ended in failure (`hasFailedLatestTurn`), child Tabs rolled in. */
  hasFailedTurn?: boolean;
  /** Auto delivery stopped for this conversation's PR and needs the person. */
  deliveryStalled?: boolean;
  isPinned?: boolean;
  snoozedUntil?: number;
  settledAt?: number;
  lastReadAt?: number | null;
  focusRestoredAt?: number | null;
  /** Its parent places it: no Pin of its own. */
  followsParent?: boolean;
  isWorktree?: boolean;
  externalHistoryProvider?: LocalProjectHistoryProvider | null;
  owner?: SessionListRowOwner | null;
  sharing?: SessionSharingState;
  /**
   * The Project group a multi-repository Session belongs to, from its frozen
   * `projectRun` snapshot. Such a row is grouped under the group, never under
   * the repository its legacy `repoFullName` projection names.
   */
  projectGroup?: { id: string; name: string } | null;
};

export type SessionListRepoState = {
  repoFullName: string;
  collapsed: boolean;
};

/** A Project group shown even before it has a conversation, so one can be started. */
export type SessionListProjectGroupState = {
  projectId: string;
  name: string;
  collapsed: boolean;
  /**
   * Deleted: listed only for the conversations that still name it, under the
   * name their snapshot recorded. It still folds like any group.
   */
  removed?: boolean;
  /** The current user may delete it (the creator). */
  canDelete?: boolean;
};

export const getProjectGroupSessionGroupKey = (projectId: string): string =>
  `projectGroup:${projectId}`;

export type SessionListRepoMove = {
  activeRepoFullName: string;
  overRepoFullName: string;
  fromIndex: number;
  toIndex: number;
  nextRepos: SessionListRepoState[];
};

export type SessionListPullRequestOpen = {
  sessionId: string;
  repoFullName: string | null;
  prUrl: string;
  prNumber: number | null;
};

export type SessionListProps = {
  sessions: SessionListRow[];
  repos: SessionListRepoState[];
  /** Project groups in display order; their rows are matched by `projectGroup.id`. */
  projectGroups?: SessionListProjectGroupState[];
  isLoading?: boolean;
  chatsCollapsed?: boolean;
  selectedSessionId?: string | null;
  /** Group key that should be highlighted (e.g. repo fullname or '__only_chats__') */
  activeGroupKey?: string | null;
  className?: string;
  onSelect?: (sessionId: string) => void;
  onSelectSession?: (sessionId: string) => void;
  /** Navigate to a root Session while restoring the precise child Tab. */
  onNavigateSessionTab?: (sessionId: string, tabSessionId: string) => void;
  onToggleRepoCollapsed?: (repoFullName: string) => void;
  onToggleChatsCollapsed?: () => void;
  onToggleProjectGroupCollapsed?: (groupKey: string) => void;
  onNewInProjectGroup?: (projectId: string) => void;
  /** Opens the group's editor; the group row's ⋯ menu offers it. */
  onOpenProjectGroupSettings?: (projectId: string) => void;
  onDeleteProjectGroup?: (projectId: string) => void;
  onArchiveProjectGroupChats?: (sessionIds: string[]) => void;
  /** Reorders Project groups; receives every listed group id in its new order. */
  onMoveProjectGroup?: (projectIds: string[]) => void;
  /** A GitHub repository row's "Edit project…": the editor seeded with it. */
  onEditRepoProject?: (repoFullName: string) => void;
  /** Jump from a repository row straight to the Pull Requests overview filtered to that repo. */
  onViewRepoPullRequests?: (repoFullName: string) => void;
  onArchiveRepoChats?: (sessionIds: string[]) => void;
  onMarkSectionRead?: MarkSectionRead;
  onArchiveSession?: (sessionId: string) => void;
  onSnoozeSession?: (sessionId: string, snoozedUntil: number) => void;
  onSettleSession?: (sessionId: string) => void;
  onMarkSessionUnread?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, nextTitle: string) => void | Promise<void>;
  /** Attach, reparent, or detach (`null`) a root conversation's logical parent. */
  onSetSessionParentConversation?: (
    sessionId: string,
    parentConversationId: string | null
  ) => void | Promise<void>;
  /** Toggle pin state for a session. Receives the next desired state (true = pin, false = unpin). */
  onTogglePinSession?: (sessionId: string, nextPinned: boolean) => void;
  /** Pin-section submenu entries for moving a session into a pin section. */
  pinSectionMenu?: SidebarPinSectionMenu;
  /**
   * Copy a shareable URL for the session. The parent owns URL construction so the
   * sidebar component can stay agnostic about workspace slugs and origins.
   */
  onCopySessionUrl?: (sessionId: string) => void;
  /** Open the share-with-team confirmation for a private session. */
  onShareSessionWithTeam?: (sessionId: string) => void;
  /** Hand an active standalone session over to the workspace's Bot. */
  onHandSessionToBot?: (sessionId: string) => void;
  onNew?: (repoFullName?: string) => void;
  onMoveRepo?: (move: SessionListRepoMove) => void;
  onOpenPullRequest?: (request: SessionListPullRequestOpen) => void;
  /** Navigate to new session page with the given repo pre-selected (or chat mode if undefined) */
  onNavigateToNewSession?: (target?: SessionRepoNavigationTarget) => void;
  /**
   * Returns an internal href for a session row. When provided, rows render as real anchors
   * so middle-click and Cmd/Ctrl-click open in a new tab. Plain left-click still routes
   * through `onSelectSession` for SPA navigation. Return undefined to disable anchor mode
   * (e.g. on Electron where there is no browser tab concept yet).
   */
  getSessionHref?: (sessionId: string) => string | undefined;
  /**
   * Always-visible action rendered at the right end of the FIRST group's
   * header row (desktop sidebar filter trigger). Also rendered in a standalone
   * row above the loading skeleton so the control stays reachable.
   */
  headerAction?: ReactNode;
  /** Content rendered below the standalone header action when no groups remain. */
  emptyState?: ReactNode;
  /**
   * Header of the top-level section this list forms (Repositories). The
   * list renders it first in every state, inside its own root, so it pins while
   * the groups scroll beneath it and leaves with the list's last row.
   */
  sectionHeader?: ReactNode;
};

export type SessionRowGroup = {
  key: string;
  label: string;
  kind: 'repo' | 'chat' | 'projectGroup';
  repoFullName: string | null;
  repoProvider?: GitHostKind | null;
  repoNavigationTarget?: SessionRepoNavigationTarget | null;
  /** Set for `projectGroup` groups. */
  projectId?: string;
  /** A deleted Project group still listing its conversations: nothing to edit or start. */
  projectGroupRemoved?: boolean;
  /** Set for a `projectGroup` the current user may delete. */
  projectGroupDeletable?: boolean;
  collapsed: boolean;
  sessions: SessionListRow[];
};

export function unreadSessionRowIds(rows: readonly SessionListRow[]) {
  return rows.filter(sidebarRowHasUnreadMessages).map((row) => row.sessionId);
}

export const MAX_VISIBLE_SESSIONS = 5;

/** Tree accessors shared by the renderer and the keyboard navigation model. */
export const SESSION_ROW_OPENED_BY_TREE_ACCESSORS = {
  getId: (session: SessionListRow) => session.sessionId,
  getOpenedBySessionId: resolveSidebarRowParentId,
} as const;

/**
 * Group ranking key. Matches `sortSessionRowsByLatestMessage` (pinned first,
 * then latest activity) so the tree's root ranking cannot undo that order.
 */
function sessionRowRootRank(session: SessionListRow): number {
  return pinnedFirstRootRank(getSortKey(session), session.isPinned);
}

/** Stable identity for a collapsed group's (absent) rows. */
const EMPTY_TREE_NODES: OpenedBySessionTreeNode<SessionListRow>[] = [];

/**
 * Rows a group renders, in render order, with their "opened by" tree geometry.
 * The cap counts TOP-LEVEL rows only, so a preview never splits an opener from
 * the Sessions it opened. `revealedRows` is how many extra roots "Show more"
 * has uncovered beyond {@link MAX_VISIBLE_SESSIONS}.
 */
export function getVisibleSessionGroupTree(
  group: SessionRowGroup,
  revealedRows: number,
  collapsedOpenedBySessionIds?: Record<string, boolean>
): OpenedBySessionTreeNode<SessionListRow>[] {
  return buildOpenedBySessionTree(group.sessions, {
    ...SESSION_ROW_OPENED_BY_TREE_ACCESSORS,
    isCollapsed: (openerId) => collapsedOpenedBySessionIds?.[openerId] === true,
    rootRank: sessionRowRootRank,
    maxRoots: MAX_VISIBLE_SESSIONS + revealedRows,
  });
}

export function getVisibleSessionGroupRows(
  group: SessionRowGroup,
  revealedRows: number,
  collapsedOpenedBySessionIds?: Record<string, boolean>
): SessionListRow[] {
  return getVisibleSessionGroupTree(group, revealedRows, collapsedOpenedBySessionIds).map(
    (node) => node.item
  );
}

/** True when the group has more TOP-LEVEL rows than the compact preview shows. */
export function sessionGroupOverflowsPreview(group: SessionRowGroup): boolean {
  return (
    countOpenedByTreeRoots(group.sessions, SESSION_ROW_OPENED_BY_TREE_ACCESSORS) >
    MAX_VISIBLE_SESSIONS
  );
}

function normalizeRepoFullName(value: SessionListRow['repoFullName']): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed : null;
}

function buildRepoGroup(
  repoFullName: string,
  repoSessions: SessionListRow[],
  collapsed: boolean
): SessionRowGroup {
  // Sort first so the group's provider, GitLab host URL, and machine come from
  // the most recently active conversation instead of arbitrary input order.
  const sorted = sortSessionRowsByLatestMessage(repoSessions);
  const representative = sorted.find((session) => session.repoProvider) ?? sorted[0];
  const repoProvider = representative?.repoProvider ?? null;
  const repoNavigationTarget: SessionRepoNavigationTarget =
    repoProvider === 'gitlab'
      ? {
          provider: 'gitlab',
          remoteRepo: {
            provider: 'gitlab',
            baseUrl:
              representative?.repoBaseUrl ??
              sorted.find((session) => session.repoBaseUrl)?.repoBaseUrl ??
              DEFAULT_GITLAB_BASE_URL,
            repoPath: repoFullName,
          },
          machineId:
            representative?.machineId ??
            sorted.find((session) => session.machineId)?.machineId ??
            null,
        }
      : { provider: 'github', repoFullName };
  return {
    key: repoFullName,
    label: repoFullName,
    kind: 'repo',
    repoFullName,
    repoProvider,
    repoNavigationTarget,
    collapsed,
    sessions: sorted,
  };
}

function normalizePrUrl(value: SessionListRow['prUrl']): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed : null;
}

function toDate(value: SessionListRow['latestMessageAt']): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function getSortKey(session: SessionListRow): number {
  const date = toDate(session.latestMessageAt);
  return date ? date.getTime() : 0;
}

export function sortSessionRowsByLatestMessage(sessions: SessionListRow[]): SessionListRow[] {
  return [...sessions].sort((a, b) => {
    // Pinned sessions stay above the rest, so users can keep work-in-progress
    // chats anchored at the top regardless of when they were last touched.
    const aPinned = a.isPinned ? 1 : 0;
    const bPinned = b.isPinned ? 1 : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;
    const byTime = getSortKey(b) - getSortKey(a);
    if (byTime !== 0) return byTime;
    const byTitle = a.title.localeCompare(b.title);
    if (byTitle !== 0) return byTitle;
    return a.sessionId.localeCompare(b.sessionId);
  });
}

export function buildGroups(
  sessions: SessionListRow[],
  repos: SessionListRepoState[],
  chatsCollapsed: boolean,
  chatsLabel: string = 'Chats',
  projectGroups: readonly SessionListProjectGroupState[] = []
): SessionRowGroup[] {
  const sessionsByRepoLower = new Map<string, SessionListRow[]>();
  const onlyChats: SessionListRow[] = [];
  const sessionsByProjectGroup = new Map<string, SessionListRow[]>();
  const removedProjectGroupNames = new Map<string, string>();

  for (const session of sessions) {
    if (session.projectGroup) {
      const id = session.projectGroup.id;
      const list = sessionsByProjectGroup.get(id);
      if (list) list.push(session);
      else sessionsByProjectGroup.set(id, [session]);
      removedProjectGroupNames.set(id, session.projectGroup.name);
      continue;
    }
    const repoFullName = normalizeRepoFullName(session.repoFullName);
    if (!repoFullName) {
      onlyChats.push(session);
      continue;
    }
    const lower = repoFullName.toLowerCase();
    const list = sessionsByRepoLower.get(lower);
    if (list) list.push(session);
    else sessionsByRepoLower.set(lower, [session]);
  }

  const ordered: SessionRowGroup[] = [];

  for (const group of projectGroups) {
    removedProjectGroupNames.delete(group.projectId);
    ordered.push({
      key: getProjectGroupSessionGroupKey(group.projectId),
      label: group.name,
      kind: 'projectGroup',
      repoFullName: null,
      projectId: group.projectId,
      ...(group.removed ? { projectGroupRemoved: true } : {}),
      ...(group.canDelete ? { projectGroupDeletable: true } : {}),
      collapsed: group.collapsed,
      sessions: sortSessionRowsByLatestMessage(sessionsByProjectGroup.get(group.projectId) ?? []),
    });
  }
  for (const [projectId, name] of [...removedProjectGroupNames].sort((a, b) =>
    a[1].localeCompare(b[1])
  )) {
    ordered.push({
      key: getProjectGroupSessionGroupKey(projectId),
      label: name,
      kind: 'projectGroup',
      repoFullName: null,
      projectId,
      projectGroupRemoved: true,
      collapsed: false,
      sessions: sortSessionRowsByLatestMessage(sessionsByProjectGroup.get(projectId) ?? []),
    });
  }

  if (onlyChats.length) {
    ordered.push({
      key: ONLY_CHATS_KEY,
      label: chatsLabel,
      kind: 'chat',
      repoFullName: null,
      collapsed: chatsCollapsed,
      sessions: sortSessionRowsByLatestMessage(onlyChats),
    });
  }

  const seenLower = new Set<string>();
  for (const repo of repos) {
    const repoName = repo.repoFullName.trim();
    if (!repoName) continue;
    const lower = repoName.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    const repoSessions = sessionsByRepoLower.get(lower);
    if (!repoSessions || repoSessions.length === 0) continue;
    const sortedSessions = sortSessionRowsByLatestMessage(repoSessions);
    const displayRepoName = normalizeRepoFullName(sortedSessions[0]?.repoFullName) || repoName;
    ordered.push(buildRepoGroup(displayRepoName, repoSessions, repo.collapsed));
  }

  const remainingEntries = [...sessionsByRepoLower.entries()]
    .filter(([lower]) => !seenLower.has(lower))
    .map(([, repoSessions]) => {
      const sortedSessions = sortSessionRowsByLatestMessage(repoSessions);
      const displayRepoName = normalizeRepoFullName(sortedSessions[0]?.repoFullName) ?? '';
      return { displayRepoName, repoSessions };
    })
    .filter((entry) => entry.displayRepoName.length > 0)
    .sort((a, b) => a.displayRepoName.localeCompare(b.displayRepoName));
  for (const { displayRepoName, repoSessions } of remainingEntries) {
    ordered.push(buildRepoGroup(displayRepoName, repoSessions, false));
  }

  return ordered;
}

function reconcileRevealedRowsByGroups(
  current: Record<string, number>,
  groups: SessionRowGroup[]
): Record<string, number> {
  let next: Record<string, number> | null = null;

  for (const group of groups) {
    const previousValue = current[group.key] ?? 0;
    const nextValue = group.collapsed ? 0 : previousValue;

    if (current[group.key] !== nextValue) {
      next ??= { ...current };
      next[group.key] = nextValue;
    }
  }

  return next ?? current;
}

// The worktree marker icon is intentionally not rendered here. SessionList only
// receives GitHub-bound or pure-chat sessions (local-project sessions are
// filtered out at the call site in loro-app-sidebar.tsx), and every GitHub
// session is a worktree by construction — so an inline icon on every row in
// the GitHub group is redundant noise. Local-project sessions get the icon
// elsewhere in LocalProjectSessionItem, where it's a meaningful distinction.
function SessionRowTime({
  latestMessageAt,
  className,
}: {
  latestMessageAt: RelativeTimeValue;
  className?: string;
}) {
  // Self-ticking on the shared minute timer: a tick re-renders only this label
  // instead of every row that used to receive `now` from the list root.
  const now = useStableNow();
  const relativeTime = formatCompactRelativeTime(latestMessageAt, now);
  return (
    <span className={cn(stylex.props(rowStyles.time).className, className)}>
      <span {...stylex.props(rowStyles.timeValue)}>{relativeTime}</span>
    </span>
  );
}

/**
 * Shallow-compares two props objects while ignoring `ignoredKeys`. Used by the
 * selection-scoped `memo` comparators below.
 */
export function shallowEqualExceptKeys<P extends object>(
  prev: P,
  next: P,
  ignoredKeys: ReadonlySet<string>
): boolean {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const key of keys) {
    if (ignoredKeys.has(key)) continue;
    if (!Object.is(prev[key as keyof P], next[key as keyof P])) return false;
  }
  return true;
}

const SELECTION_PROP_KEYS: ReadonlySet<string> = new Set(['selectedSessionId']);

/**
 * `memo` equality for sidebar session groups: a `selectedSessionId` change only
 * re-renders the group(s) containing the previously or newly selected row —
 * a session switch no longer re-renders every group in the list. All other
 * props fall back to identity comparison.
 */
function sessionGroupPropsEqual<
  P extends { selectedSessionId?: string | null; group: SessionRowGroup },
>(prev: P, next: P): boolean {
  if (!shallowEqualExceptKeys(prev, next, SELECTION_PROP_KEYS)) return false;
  if (prev.selectedSessionId === next.selectedSessionId) return true;
  const contains = (id: string | null | undefined) =>
    id != null && next.group.sessions.some((session) => session.sessionId === id);
  return !contains(prev.selectedSessionId) && !contains(next.selectedSessionId);
}

type SessionGroupSectionProps = {
  group: SessionRowGroup;
  selectedSessionId?: string | null;
  activeGroupKey?: string | null;
  /** Extra top-level rows revealed beyond {@link MAX_VISIBLE_SESSIONS}. */
  revealedRows: number;
  onSelectSession?: (sessionId: string) => void;
  onNavigateSessionTab?: (sessionId: string, tabSessionId: string) => void;
  onToggleRepoCollapsed?: (repoFullName: string) => void;
  onToggleChatsCollapsed?: () => void;
  onToggleProjectGroupCollapsed?: (groupKey: string) => void;
  onNewInProjectGroup?: (projectId: string) => void;
  /** Opens the group's editor; the group row's ⋯ menu offers it. */
  onOpenProjectGroupSettings?: (projectId: string) => void;
  onDeleteProjectGroup?: (projectId: string) => void;
  onArchiveProjectGroupChats?: (sessionIds: string[]) => void;
  /** Reorders Project groups; receives every listed group id in its new order. */
  onMoveProjectGroup?: (projectIds: string[]) => void;
  /** A GitHub repository row's "Edit project…": the editor seeded with it. */
  onEditRepoProject?: (repoFullName: string) => void;
  /** Jump from a repository row straight to the Pull Requests overview filtered to that repo. */
  onViewRepoPullRequests?: (repoFullName: string) => void;
  onArchiveRepoChats?: (sessionIds: string[]) => void;
  onMarkSectionRead?: MarkSectionRead;
  onArchiveSession?: (sessionId: string) => void;
  onSnoozeSession?: (sessionId: string, snoozedUntil: number) => void;
  onSettleSession?: (sessionId: string) => void;
  onMarkSessionUnread?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, nextTitle: string) => void | Promise<void>;
  /** Attach, reparent, or detach (`null`) a root conversation's logical parent. */
  onSetSessionParentConversation?: (
    sessionId: string,
    parentConversationId: string | null
  ) => void | Promise<void>;
  onTogglePinSession?: (sessionId: string, nextPinned: boolean) => void;
  pinSectionMenu?: SidebarPinSectionMenu;
  onCopySessionUrl?: (sessionId: string) => void;
  onShareSessionWithTeam?: (sessionId: string) => void;
  onHandSessionToBot?: (sessionId: string) => void;
  onNew?: (repoFullName?: string) => void;
  onNavigateToNewSession?: (target?: SessionRepoNavigationTarget) => void;
  onOpenPullRequest?: (request: SessionListPullRequestOpen) => void;
  /** Reveals one more page of top-level rows in this group. */
  onShowMore?: (groupKey: string) => void;
  /** Collapses this group back to its preview rows. */
  onShowLess?: (groupKey: string) => void;
  /** Opener session ids whose opened Sessions are hidden. */
  collapsedOpenedBySessionIds: Record<string, boolean>;
  onToggleOpenedBySessions?: (openerSessionId: string) => void;
  onPrefetchSession?: (sessionId: string) => void;
  onCancelPrefetchSession?: () => void;
  getSessionHref?: (sessionId: string) => string | undefined;
  dragHandle?: ReactNode;
  archiveTooltipLabel: string;
  archiveActionLabel: string;
  archiveConfirmLabel: string;
  contextMenuLabels: ContextMenuLabels;
  isMobile: boolean;
  trailingContent?: ReactNode;
  /**
   * Always-visible action at the right end of the header row, after the
   * hover-revealed trailing/"+" affordances. Lives outside the clickable
   * header area so activating it never toggles/navigates the group.
   */
  headerAction?: ReactNode;
};

export type ContextMenuLabels = {
  openPr: string;
  rename: string;
  pin: string;
  unpin: string;
  archive: string;
  settle: string;
  markUnread: string;
  copyUrl: string;
  shareWithTeam: string;
  onlyOwnerCanShare: string;
  registerDeviceToShare: string;
  loadingSharing: string;
  copyBranch: string;
  goToOpenerSession: string;
  handToBot: string;
};

type SessionGroupRowProps = Pick<
  SessionGroupSectionProps,
  | 'onSelectSession'
  | 'onNavigateSessionTab'
  | 'onArchiveSession'
  | 'onSnoozeSession'
  | 'onSettleSession'
  | 'onMarkSessionUnread'
  | 'onRenameSession'
  | 'onSetSessionParentConversation'
  | 'onTogglePinSession'
  | 'pinSectionMenu'
  | 'onCopySessionUrl'
  | 'onShareSessionWithTeam'
  | 'onHandSessionToBot'
  | 'onOpenPullRequest'
  | 'onToggleOpenedBySessions'
  | 'onPrefetchSession'
  | 'onCancelPrefetchSession'
  | 'getSessionHref'
  | 'archiveTooltipLabel'
  | 'archiveActionLabel'
  | 'archiveConfirmLabel'
  | 'contextMenuLabels'
  | 'isMobile'
> & {
  node: OpenedBySessionTreeNode<SessionListRow>;
  isSelected: boolean;
  groupKind: SessionRowGroup['kind'];
  groupRepoFullName: SessionRowGroup['repoFullName'];
  groupRepoProvider?: SessionRowGroup['repoProvider'];
  showTreeGutter: boolean;
  /** The previous visible row is a top-level one, so this child is the first under its opener. */
  followsOpener: boolean;
  moreActionsLabel: string;
  beginRename: (sessionId: string, currentTitle: string) => void;
  beginCustomSnooze: (sessionId: string, title: string) => void;
  foldedChildrenActivity?: SidebarGroupActivity | null;
};

function measureSidebarSessionTitle(row: HTMLElement, isMobile: boolean) {
  if (isMobile) return;
  const title = row.querySelector<HTMLElement>('[data-sidebar-session-title]');
  if (!title) return;
  const distance = title.scrollWidth - title.clientWidth;
  if (distance <= 8) {
    row.removeAttribute('data-sidebar-title-overflow');
    return;
  }
  row.setAttribute('data-sidebar-title-overflow', 'true');
  title.style.setProperty('--sidebar-title-distance', `${-distance}px`);
  title.style.setProperty('--sidebar-title-duration', `${Math.max(3.8, 2.4 + distance / 30)}s`);
}

function getSidebarSessionTitleOffset(title: HTMLElement) {
  const transform = getComputedStyle(title).transform;
  return transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41;
}

function setSidebarSessionTitleSwipeOffset(
  row: HTMLElement,
  title: HTMLElement,
  distance: number,
  offset: number
) {
  row.setAttribute('data-sidebar-title-overflow', 'true');
  row.setAttribute('data-sidebar-title-swiping', 'true');
  title.style.setProperty('--sidebar-title-distance', `${-distance}px`);
  title.style.setProperty('--sidebar-title-duration', `${Math.max(3.8, 2.4 + distance / 30)}s`);
  title.style.setProperty(
    '--sidebar-title-swipe-offset',
    `${Math.max(-distance, Math.min(0, offset))}px`
  );
}

/** The tree `node` is rebuilt with its group; an unchanged one must not re-render the row. */
const SESSION_GROUP_ROW_VALUE_KEYS: ReadonlySet<string> = new Set([
  'node',
  'foldedChildrenActivity',
]);
const sessionGroupRowPropsEqual = (prev: SessionGroupRowProps, next: SessionGroupRowProps) =>
  sidebarRowPropsEqual(prev, next, SESSION_GROUP_ROW_VALUE_KEYS);

/**
 * One session row of a group. Memoized on its own props so a selection change
 * re-renders only the previously and newly selected rows: a group can hold
 * hundreds of rows, each with a hover card, context menu and tooltip, and
 * re-rendering all of them was most of a session switch's render cost.
 */
const SessionGroupRow = memo(function SessionGroupRow({
  node,
  isSelected,
  groupKind,
  groupRepoFullName,
  groupRepoProvider,
  showTreeGutter,
  followsOpener,
  isMobile,
  moreActionsLabel,
  beginRename,
  beginCustomSnooze,
  foldedChildrenActivity,
  onSelectSession,
  onNavigateSessionTab,
  onArchiveSession,
  onSnoozeSession,
  onSettleSession,
  onMarkSessionUnread,
  onRenameSession,
  onSetSessionParentConversation,
  onTogglePinSession,
  pinSectionMenu,
  onCopySessionUrl,
  onShareSessionWithTeam,
  onHandSessionToBot,
  onOpenPullRequest,
  onToggleOpenedBySessions,
  onPrefetchSession,
  onCancelPrefetchSession,
  getSessionHref,
  archiveTooltipLabel,
  archiveActionLabel,
  archiveConfirmLabel,
  contextMenuLabels,
}: SessionGroupRowProps) {
  const titleSwipeRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startOffset: number;
    distance: number;
    started: boolean;
  } | null>(null);
  const suppressTitleClickRef = useRef(false);
  const { t } = useTranslation();
  const openParentPicker = useOpenParentConversationPicker();
  const isSelectable = typeof onSelectSession === 'function';
  const session = node.item;
  const openerSessionId = normalizeSessionRowId(session.openedBySessionId);
  const currentParentId = resolveSidebarRowParentId(session);
  const openerRootSessionId = resolveSidebarRowOpenerRootId(session);
  const showSelectedState = isSelected && !isMobile;
  const prUrl = normalizePrUrl(session.prUrl);
  const prNumber =
    typeof session.prNumber === 'number' && Number.isFinite(session.prNumber)
      ? session.prNumber
      : prUrl
        ? (parsePullRequestUrl(prUrl)?.number ?? null)
        : null;
  const prStatus = session.prStatus ?? 'open';
  const hasPr = Boolean(prUrl);
  const hasChanges = session.addedLines !== 0 || session.deletedLines !== 0;
  // A merged/closed PR can leave a stale "clean/mergeable" record
  // in `pullRequestState` (the webhook sets status='merged' but
  // can't clear that field, and the poller stops observing terminal
  // PRs). Gate the pill on the PR still being live.
  const isMergeable =
    hasPr &&
    session.prReadiness === 'y' &&
    prStatus !== 'merged' &&
    prStatus !== 'closed' &&
    prStatus !== 'queued';
  const showMergeablePill = isMergeable && !isSelected;
  const readOnly = session.sharing?.access === 'read';
  const canArchive = !readOnly && typeof onArchiveSession === 'function';
  const canSnooze = !readOnly && !session.followsParent && typeof onSnoozeSession === 'function';
  const canSettle = !readOnly && typeof onSettleSession === 'function';
  const canRename = !readOnly && typeof onRenameSession === 'function';
  const canSetParent = !readOnly && typeof onSetSessionParentConversation === 'function';
  const canMarkUnread =
    !currentParentId && typeof onMarkSessionUnread === 'function' && !session.hasUnreadMessages;
  const showInlineArchive = canArchive && !isMobile;
  const isChatSession = groupKind === 'chat';
  // Copy URL stays available for private sessions (the link still
  // works for the owner); sharing is a separate menu item shown only
  // while the conversation isn't team-visible.
  const shareMenuState = !session.sharing
    ? null
    : session.sharing.visibility === 'unknown'
      ? 'loading'
      : session.sharing.visibility === 'team'
        ? null
        : session.sharing.privateReason === 'machine-not-registered'
          ? 'unregistered'
          : session.sharing.canManage
            ? 'share'
            : 'owner-only';
  // Stretched-link pattern: a transparent absolute `<a>` overlays the row so
  // browsers can handle middle/Cmd-click natively (open in new tab). Plain left
  // click is intercepted via preventDefault and routed through onSelectSession for
  // SPA navigation; modified clicks fall through untouched.
  //
  // Rejected alternatives:
  //   - Wrap row content directly in `<a>`: nested interactive elements (the
  //     archive button, PR badge, branch-name copy) break the no-`<a>`-in-`<a>`
  //     rule and make accessibility/right-click fragile.
  //   - `pointer-events: none` on `<a>` + handlers on parent: kills native middle-
  //     click new-tab behavior, since the browser only triggers it when the click
  //     event actually reaches the anchor.
  //
  // The overlay sits at z-10; tooltip-bearing or otherwise interactive children
  // (archive button wrapper, PR badge, BranchName, OwnerAvatar) escape above it
  // with `relative z-20` so their hover/click events still fire. Any new
  // interactive child added inside an anchored row needs the same treatment.
  const sessionHref = isSelectable ? getSessionHref?.(session.sessionId) : undefined;
  const useAnchor = typeof sessionHref === 'string' && sessionHref.length > 0;
  const isUnsent = useSessionUnsentNewConversation(session.sessionId);
  const renderTitle = (extraClassName?: string) => (
    <span
      className={cn('sidebar-session-title-clip', stylex.props(rowStyles.titleClip).className)}
      data-sidebar-title-clip
    >
      <span
        className={cn(
          'sidebar-session-title',
          stylex.props(rowStyles.title).className,
          isUnsent && !showSelectedState && SIDEBAR_UNSENT_TITLE_CLASS,
          extraClassName
        )}
        data-sidebar-session-title
      >
        {session.title}
      </span>
    </span>
  );
  const lineBoxClassName = cn(stylex.props(rowStyles.lineBox).className, SIDEBAR_ROW_LINE_CLASS);
  const handleAnchorClick = useAnchor
    ? (event: ReactMouseEvent<HTMLAnchorElement>) => {
        if (openSessionOnModifiedClick(event, session.sessionId)) return;
        if (
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey ||
          event.button !== 0
        ) {
          return;
        }
        event.preventDefault();
        onCancelPrefetchSession?.();
        onSelectSession?.(session.sessionId);
      }
    : undefined;
  // Mobile keeps swipe-to-archive as the only row gesture; the context
  // menu (and its ⋯ button) is desktop-only. Computed before the row so
  // the end slot can reveal the ⋯ affordance.
  const canGoToOpener = Boolean(openerSessionId && isSelectable);
  const baseOpenedByTreeSlot = buildSessionRowOpenedByTreeSlot(
    node,
    t,
    onToggleOpenedBySessions ? () => onToggleOpenedBySessions(session.sessionId) : undefined
  );
  // Desktop repo rows that are not nested carry a second line (branch and time),
  // so the first child's trunk has to climb past it to reach its opener's
  // chevron. Chats, nested children, mobile rows and rows whose branch detail
  // line is turned off stay one line.
  const showBranchNames = useAtomValue(sidebarShowBranchNamesAtom);
  const showMetaLine =
    showBranchNames && !isMobile && !isChatSession && baseOpenedByTreeSlot?.kind !== 'child';
  const openedByTreeSlot =
    baseOpenedByTreeSlot?.kind === 'child' && !isMobile && !isChatSession
      ? {
          ...baseOpenedByTreeSlot,
          isFirstChild: followsOpener,
          tallOpener: followsOpener && showBranchNames,
        }
      : baseOpenedByTreeSlot;
  const openedByOpener = openedByTreeSlot?.kind === 'opener' ? openedByTreeSlot : null;
  const canToggleOpenedSessions = openedByOpener !== null;
  const canTogglePin = Boolean(onTogglePinSession) && !session.followsParent;
  const canMoveToSection =
    !session.followsParent &&
    Boolean(pinSectionMenu) &&
    (!readOnly || (session.snoozedUntil == null && session.settledAt == null));
  const hasStandardMenuActions = Boolean(
    canRename ||
    canSetParent ||
    canTogglePin ||
    canMoveToSection ||
    canSnooze ||
    canSettle ||
    canArchive ||
    canMarkUnread ||
    onCopySessionUrl ||
    shareMenuState ||
    session.branchName ||
    canGoToOpener ||
    (onOpenPullRequest && prUrl)
  );
  const hasMenuActions = !isMobile && (hasStandardMenuActions || canToggleOpenedSessions);
  const [rowMenuOpen, setRowMenuOpen] = useState(false);
  const row = (
    <div
      key={session.sessionId}
      role={!useAnchor && isSelectable ? 'button' : undefined}
      tabIndex={!useAnchor && isSelectable ? 0 : undefined}
      aria-disabled={!isSelectable ? true : undefined}
      aria-current={isSelected ? 'page' : undefined}
      data-id={`session:${session.sessionId}`}
      data-scope-item="row"
      data-sidebar-session-row
      data-sidebar-session-id={session.sessionId}
      // Drag a conversation onto a chat surface to mention it there.
      draggable
      onDragStart={(event) => {
        if (titleSwipeRef.current?.started) {
          event.preventDefault();
          return;
        }
        startSessionMentionDrag(event, {
          sessionId: session.sessionId,
          title: session.title,
          placeable: !session.followsParent,
        });
        const groupEl =
          openedByTreeSlot?.kind !== 'child'
            ? event.currentTarget.closest<HTMLElement>('[data-session-tree-group]')
            : null;
        const previewEl = groupEl ?? event.currentTarget;
        if (groupEl && event.dataTransfer?.setDragImage) {
          const rect = groupEl.getBoundingClientRect();
          event.dataTransfer.setDragImage(
            groupEl,
            event.clientX - rect.left,
            event.clientY - rect.top
          );
        }
        recordPinnedDragOrigin(session.sessionId, previewEl, event);
      }}
      className={cn(
        'group',
        // A desktop repo row is two lines (title, then branch and time); chats,
        // nested children and every mobile row stay one. The rest of the metadata (repo /
        // PR / line totals) stays in the desktop hover info card.
        // Hover marks the row with its fill only; the title keeps its color.
        stylex.props(
          sidebarSurface.row,
          rowStyles.rowBox,
          showMetaLine ? sidebarSurface.tall : sidebarSurface.snug,
          !openedByTreeSlot &&
            !isMobile &&
            (showMetaLine
              ? rowStyles.rowContentVisibilityTall
              : rowStyles.rowContentVisibilitySnug),
          showSelectedState
            ? sidebarSurface.selected
            : isSelectable && !isMobile && sidebarSurface.hover,
          isSelectable ? rowStyles.pointer : rowStyles.defaultCursor
        ).className,
        stylex.props(rowStyles.rowBorder).className,
        // Keyboard-only focus ring. Plain :focus-within also matches
        // after a mouse click (the overlay <a> keeps focus), which
        // left a permanent inset ring on the selected row that read
        // as a misplaced border.
        useAnchor && stylex.props(rowStyles.anchorFocus).className
      )}
      onPointerEnter={(event) => {
        if (event.pointerType === 'touch' || isSelected || !isSelectable) return;
        onPrefetchSession?.(session.sessionId);
      }}
      onPointerLeave={() => {
        onCancelPrefetchSession?.();
      }}
      onMouseOver={(event) => {
        if (!event.currentTarget.hasAttribute('data-sidebar-title-measured')) {
          event.currentTarget.setAttribute('data-sidebar-title-measured', 'true');
          measureSidebarSessionTitle(event.currentTarget, isMobile);
        }
      }}
      onWheel={(event) => {
        const rowElement = event.currentTarget;
        const clip = rowElement.querySelector<HTMLElement>('[data-sidebar-title-clip]');
        const title = rowElement.querySelector<HTMLElement>('[data-sidebar-session-title]');
        if (!clip || !title) return;
        const bounds = clip.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        ) {
          return;
        }

        const delta = Math.abs(event.deltaX) > 0 ? event.deltaX : event.shiftKey ? event.deltaY : 0;
        if (Math.abs(delta) < 1) return;
        if (!rowElement.hasAttribute('data-sidebar-title-overflow')) {
          measureSidebarSessionTitle(rowElement, false);
        }
        const distance = Math.abs(
          Number.parseFloat(title.style.getPropertyValue('--sidebar-title-distance'))
        );
        if (!Number.isFinite(distance) || distance <= 8) return;
        const offset = getSidebarSessionTitleOffset(title) - delta;
        setSidebarSessionTitleSwipeOffset(rowElement, title, distance, offset);
        event.preventDefault();
      }}
      onMouseLeave={(event) => {
        if (!titleSwipeRef.current?.started) {
          event.currentTarget.removeAttribute('data-sidebar-title-measured');
          event.currentTarget.removeAttribute('data-sidebar-title-overflow');
          event.currentTarget.removeAttribute('data-sidebar-title-swiping');
          event.currentTarget
            .querySelector<HTMLElement>('[data-sidebar-session-title]')
            ?.style.removeProperty('--sidebar-title-swipe-offset');
        }
      }}
      onPointerDown={(event) => {
        // A mouse drag belongs to the row: dragging a conversation into a
        // composer mentions it. Mouse users read long titles by hovering or
        // with the wheel; touch and pen have no row drag, so they slide it.
        if (event.button !== 0 || event.pointerType === 'mouse') return;
        const rowElement = event.currentTarget;
        const clip = rowElement.querySelector<HTMLElement>('[data-sidebar-title-clip]');
        const title = rowElement.querySelector<HTMLElement>('[data-sidebar-session-title]');
        if (!clip || !title) return;
        const bounds = clip.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        ) {
          return;
        }

        const distance = Math.max(0, title.scrollWidth - clip.clientWidth);
        if (distance <= 8) return;
        const offset = getSidebarSessionTitleOffset(title);
        titleSwipeRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          startOffset: Math.max(-distance, Math.min(0, offset)),
          distance,
          started: false,
        };
      }}
      onPointerMove={(event) => {
        const swipe = titleSwipeRef.current;
        if (!swipe || swipe.pointerId !== event.pointerId) return;
        const deltaX = event.clientX - swipe.startX;
        const deltaY = event.clientY - swipe.startY;
        if (!swipe.started) {
          if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) < 5) return;
          if (Math.abs(deltaY) >= Math.abs(deltaX)) {
            titleSwipeRef.current = null;
            return;
          }

          swipe.started = true;
          const title = event.currentTarget.querySelector<HTMLElement>(
            '[data-sidebar-session-title]'
          );
          if (title) {
            setSidebarSessionTitleSwipeOffset(
              event.currentTarget,
              title,
              swipe.distance,
              swipe.startOffset
            );
          }
          event.currentTarget.setPointerCapture(event.pointerId);
        }

        event.preventDefault();
        const title = event.currentTarget.querySelector<HTMLElement>(
          '[data-sidebar-session-title]'
        );
        if (!title) return;
        setSidebarSessionTitleSwipeOffset(
          event.currentTarget,
          title,
          swipe.distance,
          swipe.startOffset + deltaX
        );
      }}
      onPointerUp={(event) => {
        const swipe = titleSwipeRef.current;
        if (swipe?.pointerId !== event.pointerId) return;
        if (swipe.started) {
          suppressTitleClickRef.current = true;
          window.setTimeout(() => {
            suppressTitleClickRef.current = false;
          }, 0);
          if (!event.currentTarget.matches(':hover')) {
            event.currentTarget.removeAttribute('data-sidebar-title-overflow');
            event.currentTarget.removeAttribute('data-sidebar-title-swiping');
          }
        }
        titleSwipeRef.current = null;
      }}
      onPointerCancel={(event) => {
        const swipe = titleSwipeRef.current;
        if (swipe?.started) {
          event.currentTarget.removeAttribute('data-sidebar-title-overflow');
          event.currentTarget.removeAttribute('data-sidebar-title-swiping');
        }
        titleSwipeRef.current = null;
        suppressTitleClickRef.current = false;
      }}
      onClickCapture={(event) => {
        if (!suppressTitleClickRef.current) return;
        suppressTitleClickRef.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
      onFocus={(event) => {
        event.currentTarget.setAttribute('data-sidebar-title-measured', 'true');
        measureSidebarSessionTitle(event.currentTarget, isMobile);
        if (!isSelected && isSelectable) {
          onPrefetchSession?.(session.sessionId);
        }
      }}
      onBlur={(event) => {
        onCancelPrefetchSession?.();
        if (!event.currentTarget.matches(':hover')) {
          event.currentTarget.removeAttribute('data-sidebar-title-measured');
          event.currentTarget.removeAttribute('data-sidebar-title-overflow');
        }
      }}
      onClick={
        useAnchor
          ? undefined
          : (event) => {
              if (!isSelectable) return;
              onCancelPrefetchSession?.();
              if (openSessionOnModifiedClick(event, session.sessionId)) return;
              onSelectSession?.(session.sessionId);
            }
      }
      onKeyDown={
        useAnchor
          ? undefined
          : (e) => {
              // Nested controls (such as the opened-session disclosure) own their
              // keyboard activation. Selecting the row here would navigate before
              // the control receives its native click.
              if (e.currentTarget !== e.target) return;
              if (!isSelectable) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectSession?.(session.sessionId);
              }
            }
      }
    >
      {useAnchor && sessionHref ? (
        <a
          href={sessionHref}
          aria-label={session.title}
          // The overlay anchor covers the row, so it is what a drag
          // starts on; left draggable it would drag its link instead.
          draggable={false}
          {...stylex.props(rowStyles.anchor)}
          onClick={handleAnchorClick}
        />
      ) : null}
      <div
        {...stylex.props(
          rowStyles.rowContent,
          showMetaLine ? rowStyles.rowContentTop : rowStyles.rowContentCenter,
          isMobile ? rowStyles.rowContentMobile : rowStyles.rowContentDesktop
        )}
      >
        {/* On a two-line row the leading and end slots sit in a box one title line
            tall, so they stay on the title line; otherwise the box disappears. */}
        <div className={lineBoxClassName}>
          <SessionRowLeadingSlot openedByTree={openedByTreeSlot} />
        </div>
        <div {...stylex.props(showMetaLine ? rowStyles.metaColumn : rowStyles.contents)}>
          <div
            className={cn(
              // Body role: conversation titles match prose in every organize mode.
              stylex.props(rowStyles.titleRow).className,
              SIDEBAR_ROW_LINE_CLASS,
              SIDEBAR_ROW_TEXT_CLASS,
              stylex.props(sidebarSurface.title, showSelectedState && sidebarSurface.titleSelected)
                .className
            )}
            // Double-click to rename is scoped to the title only, so it can't
            // be triggered by double-clicking the Archive confirm button.
            onDoubleClick={(e) => {
              if (!canRename) return;
              e.preventDefault();
              e.stopPropagation();
              beginRename(session.sessionId, session.title);
            }}
          >
            <SessionRowAuthorAvatar author={session.owner} />
            {session.isPinned ? <Pin aria-hidden="true" {...stylex.props(rowStyles.pin)} /> : null}
            {renderTitle()}
          </div>
          {showMetaLine ? (
            <SidebarSessionMetaLine
              branchName={session.branchName}
              latestMessageAt={session.latestMessageAt}
            />
          ) : null}
        </div>
        {/* Keep PR at the right edge. Line totals stay in the hover card. */}
        <div className={lineBoxClassName}>
          <NativePluginRow
            kind="trailing"
            sessionId={session.sessionId}
            active={showSelectedState}
          />
          <SidebarRowEndSlot
            sessionId={session.sessionId}
            selected={showSelectedState}
            isWaitingPermission={session.isWaitingPermission}
            isWorking={session.isWorking}
            hasFailedTurn={session.hasFailedTurn}
            hasUnreadMessages={!currentParentId && session.hasUnreadMessages}
            foldedChildrenActivity={foldedChildrenActivity}
            prStatus={hasPr ? prStatus : null}
            restIcon={
              isChatSession ? (
                <span
                  className={cn(
                    stylex.props(rowStyles.endRow).className,
                    useAnchor && stylex.props(rowStyles.endRowRaised).className
                  )}
                >
                  <SessionRowTime
                    latestMessageAt={session.latestMessageAt}
                    className={cn(
                      SIDEBAR_CAPTION_TEXT_CLASS,
                      stylex.props(rowStyles.muted).className
                    )}
                  />
                </span>
              ) : hasPr || showMergeablePill || isMobile ? (
                <span
                  className={cn(
                    SIDEBAR_CAPTION_TEXT_CLASS,
                    stylex.props(rowStyles.endRowMeta).className,
                    useAnchor && stylex.props(rowStyles.endRowRaised).className
                  )}
                >
                  {isMobile ? (
                    <SessionRowTime
                      latestMessageAt={session.latestMessageAt}
                      className={stylex.props(rowStyles.muted).className}
                    />
                  ) : null}
                  {showMergeablePill ? <SessionMergeablePill /> : null}
                  {hasPr ? (
                    <SessionPrIcon
                      compact
                      prStatus={prStatus}
                      prCiState={session.prCiState}
                      prUrl={session.prUrl}
                    />
                  ) : null}
                </span>
              ) : undefined
            }
            menu={hasMenuActions ? <SessionRowMenuButton label={moreActionsLabel} /> : undefined}
            archive={
              showInlineArchive && onSettleSession ? (
                <SidebarRowActionButton
                  label={t('sessions.contextMenu.settle', 'Settle')}
                  icon={<CheckCircle2 size={14} aria-hidden="true" />}
                  onConfirm={() => onSettleSession(session.sessionId)}
                />
              ) : showInlineArchive ? (
                <SidebarRowArchiveButton
                  label={archiveTooltipLabel}
                  confirmLabel={archiveConfirmLabel}
                  onConfirm={() => onArchiveSession?.(session.sessionId)}
                />
              ) : undefined
            }
          />
        </div>
      </div>
    </div>
  );
  // Desktop repo rows get a hover info card wrapping the whole row/menu.
  const showInfoCard = !isMobile;
  const menuRow = hasMenuActions ? (
    <ContextMenu.Root key={session.sessionId} onOpenChange={setRowMenuOpen}>
      <ContextMenu.Trigger>{row}</ContextMenu.Trigger>
      <ContextMenu.Content minWidth={180}>
        <SessionRowOpenedByMenuItems
          opener={openedByOpener}
          goToOpenerLabel={contextMenuLabels.goToOpenerSession}
        />
        {canTogglePin ? (
          <ContextMenu.Item
            icon={session.isPinned ? PinOff : Pin}
            onClick={() => {
              onTogglePinSession?.(session.sessionId, !session.isPinned);
            }}
          >
            {session.isPinned ? contextMenuLabels.unpin : contextMenuLabels.pin}
          </ContextMenu.Item>
        ) : null}
        {canMoveToSection && pinSectionMenu ? (
          <SessionRowPinSectionSubmenu
            itemId={session.sessionId}
            menu={pinSectionMenu}
            currentSectionId={session.isPinned ? pinSectionMenu.currentSectionId : undefined}
          />
        ) : null}
        {canSnooze && onSnoozeSession ? (
          <SessionRowSnoozeSubmenu
            sessionId={session.sessionId}
            title={session.title}
            onSnooze={onSnoozeSession}
            onBeginCustomSnooze={beginCustomSnooze}
          />
        ) : null}
        {canSettle && onSettleSession ? (
          <ContextMenu.Item icon={CheckCircle2} onClick={() => onSettleSession(session.sessionId)}>
            {contextMenuLabels.settle}
          </ContextMenu.Item>
        ) : null}
        {canMarkUnread ? (
          <ContextMenu.Item
            icon={MailOpen}
            onClick={() => {
              onMarkSessionUnread?.(session.sessionId);
            }}
          >
            {contextMenuLabels.markUnread}
          </ContextMenu.Item>
        ) : null}
        {canRename ? (
          <ContextMenu.Item
            icon={Pencil}
            onClick={() => {
              beginRename(session.sessionId, session.title);
            }}
          >
            {contextMenuLabels.rename}
          </ContextMenu.Item>
        ) : null}
        {canSetParent ? (
          <SessionRowParentMenuItems
            hasParent={Boolean(currentParentId)}
            onSetParent={() =>
              openParentPicker({
                sessionId: session.sessionId as SessionId,
                sessionTitle: session.title,
                onSelectParent: onSetSessionParentConversation
                  ? async (id, parentId) => {
                      await onSetSessionParentConversation(id, parentId);
                    }
                  : undefined,
              })
            }
            onDetachParent={() =>
              detachSessionParentWithToast(
                onSetSessionParentConversation
                  ? () => onSetSessionParentConversation(session.sessionId, null)
                  : undefined
              )
            }
          />
        ) : null}
        {(openedByOpener ||
          canTogglePin ||
          canMoveToSection ||
          canMarkUnread ||
          canRename ||
          canSetParent) &&
        (onCopySessionUrl || session.branchName || shareMenuState) ? (
          <ContextMenu.Separator />
        ) : null}
        {onCopySessionUrl ? (
          <ContextMenu.Item
            icon={Link2}
            onClick={() => {
              onCopySessionUrl(session.sessionId);
            }}
          >
            {contextMenuLabels.copyUrl}
          </ContextMenu.Item>
        ) : null}
        {session.branchName ? (
          <ContextMenu.Item
            icon={GitBranch}
            onClick={() => {
              void copyTextToClipboard(session.branchName).catch(() => {});
            }}
          >
            {contextMenuLabels.copyBranch}
          </ContextMenu.Item>
        ) : null}
        {shareMenuState ? (
          <ContextMenu.Item
            disabled={shareMenuState !== 'share'}
            icon={
              shareMenuState === 'share' ? (
                Users
              ) : shareMenuState === 'loading' ? (
                <Spinner size="small" label={null} />
              ) : (
                LockKeyhole
              )
            }
            onClick={() => {
              onShareSessionWithTeam?.(session.sessionId);
            }}
          >
            {shareMenuState === 'share'
              ? contextMenuLabels.shareWithTeam
              : shareMenuState === 'unregistered'
                ? contextMenuLabels.registerDeviceToShare
                : shareMenuState === 'owner-only'
                  ? contextMenuLabels.onlyOwnerCanShare
                  : contextMenuLabels.loadingSharing}
          </ContextMenu.Item>
        ) : null}
        {onHandSessionToBot ? (
          <ContextMenu.Item
            icon={Bot}
            onClick={() => {
              onHandSessionToBot(session.sessionId);
            }}
          >
            {contextMenuLabels.handToBot}
          </ContextMenu.Item>
        ) : null}
        {(openedByOpener ||
          canTogglePin ||
          canMoveToSection ||
          canMarkUnread ||
          canRename ||
          canSetParent ||
          onCopySessionUrl ||
          session.branchName ||
          shareMenuState) &&
        ((onOpenPullRequest && prUrl) ||
          (canGoToOpener && openerSessionId) ||
          isElectronRenderer()) ? (
          <ContextMenu.Separator />
        ) : null}
        {onOpenPullRequest && prUrl ? (
          <ContextMenu.Item
            icon={GitPullRequest}
            onClick={() => {
              onOpenPullRequest({
                sessionId: session.sessionId,
                repoFullName: groupRepoFullName,
                prUrl,
                prNumber,
              });
            }}
          >
            {contextMenuLabels.openPr}
          </ContextMenu.Item>
        ) : null}
        <SessionRowOpenedByMenuItems
          goToOpener={
            canGoToOpener && openerSessionId
              ? () => {
                  if (onNavigateSessionTab && openerRootSessionId) {
                    onNavigateSessionTab(openerRootSessionId, openerSessionId);
                    return;
                  }
                  onSelectSession?.(openerSessionId);
                }
              : undefined
          }
          goToOpenerLabel={contextMenuLabels.goToOpenerSession}
        />
        <SessionWindowMenuItem sessionId={session.sessionId} />
        {(openedByOpener ||
          canTogglePin ||
          canMoveToSection ||
          canMarkUnread ||
          canRename ||
          canSetParent ||
          onCopySessionUrl ||
          session.branchName ||
          shareMenuState ||
          (onOpenPullRequest && prUrl) ||
          (canGoToOpener && openerSessionId) ||
          isElectronRenderer()) &&
        canArchive ? (
          <ContextMenu.Separator />
        ) : null}
        {canArchive ? (
          <ContextMenu.Item
            icon={Archive}
            onClick={() => {
              onArchiveSession(session.sessionId);
            }}
          >
            {contextMenuLabels.archive}
          </ContextMenu.Item>
        ) : null}
      </ContextMenu.Content>
    </ContextMenu.Root>
  ) : (
    row
  );

  // The hover info card (right side) carries the time / repo / branch / PR /
  // diff pulled out of the now single-line row. It is a hoverable card, so the
  // branch is copyable and the PR opens on click.
  const rowRepoProvider: GitHostKind =
    groupKind === 'repo'
      ? (groupRepoProvider ?? session.repoProvider ?? 'github')
      : (session.repoProvider ?? 'github');
  const rowRepo = groupRepoFullName
    ? { fullName: groupRepoFullName, provider: rowRepoProvider }
    : null;
  const desktopRow = showInfoCard ? (
    <SessionInfoHoverCard
      extraContent={
        <NativePluginRow kind="hover" sessionId={session.sessionId} active={showSelectedState} />
      }
      key={session.sessionId}
      menuOpen={hasMenuActions && rowMenuOpen}
      kind={isChatSession ? 'chat' : rowRepo?.provider === 'gitlab' ? 'gitlab' : 'github'}
      author={session.owner ?? undefined}
      title={session.title}
      isWorktree={session.isWorktree}
      latestMessageAt={session.latestMessageAt}
      snoozedUntil={session.snoozedUntil ?? null}
      settledAt={session.settledAt ?? null}
      lastReadAt={session.lastReadAt ?? null}
      focusRestoredAt={session.focusRestoredAt ?? null}
      isWaitingPermission={session.isWaitingPermission}
      repo={rowRepo}
      machineName={session.machineName}
      historyBackend={session.historyBackend}
      branchName={session.branchName}
      prStatus={hasPr ? prStatus : undefined}
      prCiState={session.prCiState}
      prNumber={prNumber}
      prUrl={prUrl}
      onOpenPullRequest={
        onOpenPullRequest && prUrl
          ? () =>
              onOpenPullRequest({
                sessionId: session.sessionId,
                repoFullName: groupRepoFullName,
                prUrl,
                prNumber,
              })
          : undefined
      }
      addedLines={hasChanges ? session.addedLines : undefined}
      deletedLines={hasChanges ? session.deletedLines : undefined}
      sharing={session.sharing}
    >
      {menuRow}
    </SessionInfoHoverCard>
  ) : (
    menuRow
  );

  const rowContent =
    !canArchive || !isMobile ? (
      desktopRow
    ) : (
      <SwipeActionRow
        key={session.sessionId}
        enabled={isMobile}
        rootXstyle={rowStyles.swipeRoot}
        contentXstyle={rowStyles.swipeContent}
        actions={[
          {
            key: 'archive',
            label: archiveActionLabel,
            ariaLabel: archiveTooltipLabel,
            icon: <Archive className={stylex.props(rowStyles.archiveIcon).className} />,
            hideLabel: groupKind === 'chat',
            xstyle: rowStyles.archiveAction,
            onClick: () => onArchiveSession?.(session.sessionId),
          },
        ]}
        onCommit={() => onArchiveSession?.(session.sessionId)}
      >
        {menuRow}
      </SwipeActionRow>
    );

  return (
    <SessionOpenedByTreeRow key={session.sessionId} depth={node.depth} gutter={showTreeGutter}>
      {rowContent}
    </SessionOpenedByTreeRow>
  );
}, sessionGroupRowPropsEqual);

/**
 * A Project group's row, built like a local project's: the group mark turns
 * into the fold chevron on hover, the row starts a conversation in the group,
 * and the hover controls are the same ⋯ / new chat / drag handle in the same
 * places. The ⋯ opens the row's own context menu.
 */
function GroupHoverControls({
  showMenu,
  moreActionsLabel,
  showNewChat,
  newChatLabel,
  onNewChat,
  dragHandle,
}: {
  showMenu: boolean;
  moreActionsLabel: string;
  showNewChat: boolean;
  newChatLabel: string;
  onNewChat?: () => void;
  dragHandle?: ReactNode;
}) {
  if (!showMenu && !showNewChat && !dragHandle) return null;
  return (
    <div {...stylex.props(rowStyles.projectControls)}>
      {showMenu ? (
        <button
          type="button"
          className={cn(SIDEBAR_HOVER_ACTION_CLASS, SIDEBAR_MENU_TRIGGER_OPEN_CLASS)}
          aria-label={moreActionsLabel}
          onClick={(event) => {
            // Open the row's own right-click menu from a left click.
            event.preventDefault();
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            event.currentTarget.dispatchEvent(
              new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: Math.round(rect.left),
                clientY: Math.round(rect.bottom),
              })
            );
          }}
        >
          <MoreHorizontal {...stylex.props(rowStyles.smallGlyph)} />
        </button>
      ) : null}
      {showNewChat ? (
        <button
          type="button"
          className={SIDEBAR_HOVER_ACTION_CLASS}
          aria-label={newChatLabel}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onNewChat?.();
          }}
        >
          <SquarePen {...stylex.props(rowStyles.smallGlyph)} />
        </button>
      ) : null}
      {dragHandle}
    </div>
  );
}

function ProjectGroupHeaderRow({
  group,
  selected,
  isMobile,
  activity,
  dragHandle,
  onToggle,
  onNew,
  onOpenSettings,
  onArchiveChats,
  onMarkSectionRead,
  onDelete,
  headerAction,
}: {
  group: SessionRowGroup;
  selected: boolean;
  isMobile: boolean;
  activity: SidebarGroupActivity | null;
  dragHandle?: ReactNode;
  onToggle?: () => void;
  onNew?: () => void;
  onOpenSettings?: () => void;
  onArchiveChats?: (sessionIds: string[]) => void;
  onMarkSectionRead?: MarkSectionRead;
  onDelete?: () => void;
  headerAction?: ReactNode;
}) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const sessionIds = useMemo(() => group.sessions.map((row) => row.sessionId), [group.sessions]);
  const showMenu =
    !isMobile &&
    (Boolean(onOpenSettings) ||
      Boolean(onArchiveChats) ||
      Boolean(onDelete) ||
      Boolean(onMarkSectionRead));
  const showNew = !isMobile && Boolean(onNew);
  const activate = onNew ?? onToggle;

  const row = (
    <div
      role={activate ? 'button' : undefined}
      tabIndex={activate ? 0 : -1}
      aria-label={group.label}
      aria-current={selected ? 'page' : undefined}
      data-id={`group:${group.key}`}
      data-scope-item="row"
      data-sidebar-group-key={group.key}
      data-menu-open={menuOpen ? '' : undefined}
      className={cn(
        'group',
        stylex.props(
          rowStyles.projectHeader,
          sidebarSurface.heading,
          !selected && !isMobile
            ? rowStyles.projectHeaderInteractive
            : rowStyles.projectHeaderPlain,
          selected && rowStyles.projectHeaderSelected,
          activate ? rowStyles.pointer : rowStyles.defaultCursor
        ).className,
        SIDEBAR_ROW_TEXT_CLASS
      )}
      onClick={activate}
      onKeyDown={(event) => {
        if (!activate || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        activate();
      }}
    >
      <button
        type="button"
        {...stylex.props(rowStyles.projectToggle)}
        aria-label={t('common.toggle', 'Toggle')}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onToggle?.();
        }}
      >
        <Folders
          aria-hidden="true"
          className={cn(
            stylex.props(
              rowStyles.projectGlyph,
              isMobile ? rowStyles.hidden : rowStyles.projectFolderDesktop
            ).className
          )}
        />
        <ChevronDown
          aria-hidden="true"
          className={cn(
            stylex.props(
              rowStyles.projectGlyph,
              rowStyles.projectChevron,
              isMobile ? rowStyles.projectGlyphVisible : rowStyles.projectChevronDesktop,
              group.collapsed ? rowStyles.projectChevronCollapsed : rowStyles.projectChevronOpen
            ).className
          )}
        />
      </button>
      <span {...stylex.props(rowStyles.projectLabel)}>{group.label}</span>
      <GroupHoverControls
        showMenu={showMenu}
        moreActionsLabel={t('sessions.moreActions', 'More actions')}
        showNewChat={showNew}
        newChatLabel={t('sidebar.projectGroups.newChat', 'New chat in this project group')}
        onNewChat={onNew}
        dragHandle={dragHandle}
      />
      {activity ? <SidebarGroupActivityMark activity={activity} /> : null}
    </div>
  );

  return (
    <div className={cn('group', stylex.props(rowStyles.projectHeaderWrap).className)}>
      {showMenu ? (
        <ContextMenu.Root onOpenChange={setMenuOpen}>
          <ContextMenu.Trigger render={row} />
          <ContextMenu.Content minWidth={180}>
            {onMarkSectionRead ? (
              <SidebarSectionReadItem
                contextMenu
                onMarkSectionRead={onMarkSectionRead}
                getUnreadIds={() => unreadSessionRowIds(group.sessions)}
              />
            ) : null}
            {onOpenSettings ? (
              <ContextMenu.Item icon={Folders} onClick={onOpenSettings}>
                {t('sidebar.projectGroups.settings', 'Edit project group')}
              </ContextMenu.Item>
            ) : null}
            {onArchiveChats ? (
              <ContextMenu.Item
                icon={Archive}
                disabled={sessionIds.length === 0}
                onClick={() => onArchiveChats(sessionIds)}
              >
                {t('sidebar.localProjects.archiveChats', 'Archive chats')}
              </ContextMenu.Item>
            ) : null}
            {/* The same action a folder row offers. */}
            {onDelete ? (
              <ContextMenu.Item icon={Trash2} onClick={onDelete}>
                {t('sidebar.localProjects.remove', 'Remove project')}
              </ContextMenu.Item>
            ) : null}
          </ContextMenu.Content>
        </ContextMenu.Root>
      ) : (
        row
      )}
      {headerAction ? (
        <div {...stylex.props(rowStyles.projectHeaderAction)}>{headerAction}</div>
      ) : null}
    </div>
  );
}

const SessionGroupSection = memo(function SessionGroupSection({
  group,
  selectedSessionId,
  activeGroupKey,
  revealedRows,
  onSelectSession,
  onNavigateSessionTab,
  onToggleRepoCollapsed,
  onToggleChatsCollapsed,
  onToggleProjectGroupCollapsed,
  onNewInProjectGroup,
  onOpenProjectGroupSettings,
  onDeleteProjectGroup,
  onArchiveProjectGroupChats,
  onEditRepoProject,
  onViewRepoPullRequests,
  onArchiveRepoChats,
  onMarkSectionRead,
  onArchiveSession,
  onSnoozeSession,
  onSettleSession,
  onMarkSessionUnread,
  onRenameSession,
  onSetSessionParentConversation,
  onTogglePinSession,
  pinSectionMenu,
  onCopySessionUrl,
  onShareSessionWithTeam,
  onHandSessionToBot,
  onNew,
  onNavigateToNewSession,
  onOpenPullRequest,
  onShowMore,
  onShowLess,
  collapsedOpenedBySessionIds,
  onToggleOpenedBySessions,
  onPrefetchSession,
  onCancelPrefetchSession,
  getSessionHref,
  dragHandle,
  archiveTooltipLabel,
  archiveActionLabel,
  archiveConfirmLabel,
  contextMenuLabels,
  isMobile,
  trailingContent,
  headerAction,
}: SessionGroupSectionProps) {
  const { t } = useTranslation();
  const moreActionsLabel = t('sessions.moreActions', 'More actions');
  const repoNewChatLabel = t('sidebar.repo.newChat', 'New chat');
  const isProjectGroup = group.kind === 'projectGroup';
  const isDesktopRepo = group.kind === 'repo' && Boolean(group.repoFullName) && !isMobile;
  const hasRepoSecondaryMenuActions =
    Boolean(onMarkSectionRead) ||
    Boolean(onViewRepoPullRequests) ||
    Boolean(onEditRepoProject) ||
    Boolean(onArchiveRepoChats);
  // A repository row offers the hover controls and menu a folder row does; touch has no hover controls.
  const showRepoNewChatButton = isDesktopRepo && Boolean(onNavigateToNewSession || onNew);
  const repoMenuEnabled = showRepoNewChatButton || (isDesktopRepo && hasRepoSecondaryMenuActions);
  const handleRepoNewChat = () => {
    if (onNavigateToNewSession) {
      onNavigateToNewSession(group.repoNavigationTarget ?? undefined);
    } else if (group.repoFullName) {
      onNew?.(group.repoFullName);
    }
  };
  const [repoMenuOpen, setRepoMenuOpen] = useState(false);
  const showGroupHeaderIcon = group.kind === 'repo' || isProjectGroup;
  const [renameTarget, setRenameTarget] = useState<RenameSessionDialogTarget | null>(null);
  const [customSnoozeTarget, setCustomSnoozeTarget] = useState<CustomSnoozeDialogTarget | null>(
    null
  );
  const beginRename = useCallback((sessionId: string, currentTitle: string) => {
    setRenameTarget({ sessionId: sessionId as SessionId, initialTitle: currentTitle });
  }, []);
  const beginCustomSnooze = useCallback((sessionId: string, title: string) => {
    setCustomSnoozeTarget({ sessionId, title });
  }, []);
  const isActiveGroup = activeGroupKey === group.key;
  const showActiveGroupState = isActiveGroup && !isMobile;
  const canToggle =
    group.kind === 'repo'
      ? typeof onToggleRepoCollapsed === 'function'
      : isProjectGroup
        ? typeof onToggleProjectGroupCollapsed === 'function'
        : typeof onToggleChatsCollapsed === 'function';
  // A project group starts its conversations from its own handler; the repo
  // and chat navigation callbacks name a repository, which a group is not.
  const canNavigate = isProjectGroup
    ? typeof onNewInProjectGroup === 'function'
    : typeof onNavigateToNewSession === 'function';
  const canCreateNew = isProjectGroup
    ? typeof onNewInProjectGroup === 'function'
    : typeof onNew === 'function';
  const handleToggleGroup = () => {
    if (!canToggle) return;
    if (isProjectGroup) {
      onToggleProjectGroupCollapsed?.(group.key);
      return;
    }
    if (group.kind === 'repo' && group.repoFullName) {
      onToggleRepoCollapsed?.(group.repoFullName);
      return;
    }
    if (group.kind === 'chat') onToggleChatsCollapsed?.();
  };
  const handleNavigate = () => {
    if (isProjectGroup) {
      if (group.projectId) onNewInProjectGroup?.(group.projectId);
      return;
    }
    onNavigateToNewSession?.(group.repoNavigationTarget ?? undefined);
  };

  // `group` is a fresh object on every sidebar data change (live status, new
  // message), so without a memo these O(n) resolutions would re-run at
  // agent-activity frequency just to show five rows. A collapsed group renders
  // nothing, so it skips them entirely.
  const { canRevealRows, hasMoreRows, visibleNodes, showTreeGutter } = useMemo(() => {
    if (group.collapsed) {
      return {
        canRevealRows: false,
        hasMoreRows: false,
        visibleNodes: EMPTY_TREE_NODES,
        showTreeGutter: false,
      };
    }
    const nodes = getVisibleSessionGroupTree(group, revealedRows, collapsedOpenedBySessionIds);
    const rootCount = countOpenedByTreeRoots(group.sessions, SESSION_ROW_OPENED_BY_TREE_ACCESSORS);
    return {
      canRevealRows: rootCount > MAX_VISIBLE_SESSIONS,
      hasMoreRows: rootCount > MAX_VISIBLE_SESSIONS + revealedRows,
      visibleNodes: nodes,
      // Only a group that actually contains an MCP-opened Session enables the
      // tree wrapper. Within it, unrelated top-level rows keep flat geometry.
      showTreeGutter: hasOpenedByTreeNesting(nodes),
    };
  }, [collapsedOpenedBySessionIds, group, revealedRows]);
  // A folded group still says whether anything inside it needs the user.
  const sendStates = useAtomValue(sessionSendStatesAtom);
  const collapsedActivity = useMemo(
    () =>
      group.collapsed
        ? summarizeSidebarGroupActivity(group.sessions, sendStates, (row) => row.sessionId)
        : null,
    [group.collapsed, group.sessions, sendStates]
  );
  const foldedChildrenActivityById = useMemo(
    () =>
      buildFoldedChildrenActivityMap(
        visibleNodes,
        (row) => row,
        sendStates,
        (row) => row.sessionId
      ),
    [sendStates, visibleNodes]
  );
  const showMoreLabel = t('sessions.showMore', 'Show more');
  const showLessLabel = t('sessions.showLess', 'Show less');
  const resolvedTrailingContent = trailingContent ?? (group.collapsed ? null : dragHandle);
  // A repo ("loro-dev/loro") is a second-level row like a project: 14px
  // regular in the sidebar row color with a 16px avatar and a hover fill.
  // "Chats" is a top-level group label like a machine or Repositories:
  // the shared group label type (small, bold, faint, no icon), no hover fill,
  // and it sticks over its conversations while they scroll.
  const isGroupLabel = group.kind === 'chat';
  const showChatsMenu = isGroupLabel && !isMobile && Boolean(onMarkSectionRead);
  // A repo row takes its ink from `sidebarSurface.row`.
  const headerBaseColorClass = isGroupLabel ? SIDEBAR_GROUP_LABEL_COLOR_CLASS : undefined;
  const headerTypographyClass = isGroupLabel
    ? SIDEBAR_GROUP_LABEL_CLASS
    : cn(SIDEBAR_ROW_TEXT_CLASS, stylex.props(sidebarSurface.heading).className);

  return (
    <div
      className={
        stylex.props(
          rowStyles.groupStack,
          isProjectGroup
            ? rowStyles.projectGroupSpacing
            : group.collapsed
              ? rowStyles.groupSpacingCollapsed
              : rowStyles.groupSpacing,
          isGroupLabel && rowStyles.groupStackTop
        ).className
      }
    >
      {isProjectGroup ? (
        <div className={SIDEBAR_STICKY_SUBSECTION_HEADER_CLASS}>
          <ProjectGroupHeaderRow
            group={group}
            selected={showActiveGroupState}
            isMobile={isMobile}
            activity={collapsedActivity}
            dragHandle={dragHandle}
            onToggle={canToggle ? handleToggleGroup : undefined}
            onNew={
              !group.projectGroupRemoved && group.projectId && onNewInProjectGroup
                ? () => onNewInProjectGroup(group.projectId!)
                : undefined
            }
            onOpenSettings={
              !group.projectGroupRemoved && group.projectId && onOpenProjectGroupSettings
                ? () => onOpenProjectGroupSettings(group.projectId!)
                : undefined
            }
            onArchiveChats={onArchiveProjectGroupChats}
            onMarkSectionRead={onMarkSectionRead}
            onDelete={
              group.projectGroupDeletable && group.projectId && onDeleteProjectGroup
                ? () => onDeleteProjectGroup(group.projectId!)
                : undefined
            }
            headerAction={headerAction}
          />
        </div>
      ) : (
        <div
          data-session-list-group
          data-sidebar-section-header={isGroupLabel ? '' : undefined}
          className={cn(
            'group',
            stylex.props(
              stylex.defaultMarker(),
              isGroupLabel && sidebarSectionHeaderMarker,
              rowStyles.groupRow,
              isGroupLabel ? rowStyles.groupRowLabel : rowStyles.groupRowSection
            ).className,
            isGroupLabel
              ? SIDEBAR_STICKY_SECTION_HEADER_CLASS
              : SIDEBAR_STICKY_SUBSECTION_HEADER_CLASS
          )}
        >
          {(() => {
            const headerRow = (
              <div
                role={canNavigate || canToggle ? 'button' : undefined}
                tabIndex={canNavigate || canToggle ? 0 : -1}
                data-id={`group:${group.key}`}
                data-scope-item="row"
                data-sidebar-group-key={group.key}
                data-menu-open={repoMenuOpen ? '' : undefined}
                className={cn(
                  'group',
                  stylex.props(
                    rowStyles.groupHeader,
                    isGroupLabel
                      ? rowStyles.groupHeaderLabel
                      : isMobile
                        ? rowStyles.groupHeaderSectionMobile
                        : rowStyles.groupHeaderSectionDesktop,
                    showActiveGroupState
                      ? rowStyles.groupHeaderActive
                      : canNavigate || canToggle
                        ? rowStyles.groupHeaderPointer
                        : rowStyles.groupHeaderDefault,
                    sidebarSurface.row,
                    showActiveGroupState
                      ? sidebarSurface.selected
                      : canNavigate && !isMobile && !isGroupLabel && sidebarSurface.hover,
                    !showActiveGroupState &&
                      isGroupLabel &&
                      (canNavigate && !isMobile
                        ? rowStyles.groupLabelHover
                        : rowStyles.groupLabelInk)
                  ).className,
                  headerTypographyClass,
                  !showActiveGroupState && headerBaseColorClass
                )}
                onClick={canNavigate ? handleNavigate : handleToggleGroup}
                onKeyDown={
                  canNavigate || canToggle
                    ? (e) => {
                        // Nested controls (toggle, More actions, New chat) own their keyboard activation.
                        if (e.currentTarget !== e.target) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          if (canNavigate) {
                            handleNavigate();
                          } else {
                            handleToggleGroup();
                          }
                        }
                      }
                    : undefined
                }
              >
                {showGroupHeaderIcon ? (
                  <button
                    type="button"
                    {...stylex.props(rowStyles.groupToggle)}
                    onClick={
                      canToggle
                        ? (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            handleToggleGroup();
                          }
                        : undefined
                    }
                  >
                    <RemoteRepoIcon
                      repoFullName={group.repoFullName}
                      provider={group.repoProvider}
                      className={
                        stylex.props(
                          rowStyles.groupMark,
                          canToggle && (isMobile ? rowStyles.hidden : rowStyles.groupFade)
                        ).className
                      }
                    />
                    {canToggle && (
                      <ChevronDown
                        {...stylex.props(
                          rowStyles.groupChevron,
                          group.collapsed
                            ? rowStyles.groupChevronCollapsed
                            : rowStyles.groupChevronOpen,
                          !isMobile && rowStyles.groupGlyphReveal
                        )}
                      />
                    )}
                  </button>
                ) : null}
                <span {...stylex.props(rowStyles.groupName)}>{group.label}</span>
                {!showGroupHeaderIcon && canToggle ? (
                  <ChevronDown
                    {...stylex.props(
                      rowStyles.groupChevronTrailing,
                      group.collapsed
                        ? rowStyles.groupChevronCollapsed
                        : rowStyles.groupChevronOpen,
                      !group.collapsed && !isMobile && rowStyles.groupGlyphReveal
                    )}
                    aria-hidden="true"
                  />
                ) : null}
                <span {...stylex.props(rowStyles.spacer)} aria-hidden="true" />
                <GroupHoverControls
                  showMenu={repoMenuEnabled}
                  moreActionsLabel={moreActionsLabel}
                  showNewChat={showRepoNewChatButton}
                  newChatLabel={repoNewChatLabel}
                  onNewChat={handleRepoNewChat}
                />
                {collapsedActivity && !showChatsMenu ? (
                  <SidebarGroupActivityMark activity={collapsedActivity} />
                ) : null}
              </div>
            );
            if (!repoMenuEnabled || !group.repoFullName) return headerRow;
            const repoFullName = group.repoFullName;
            return (
              <ContextMenu.Root onOpenChange={setRepoMenuOpen}>
                <ContextMenu.Trigger render={headerRow} />
                <ContextMenu.Content minWidth={180}>
                  {showRepoNewChatButton ? (
                    <>
                      <ContextMenu.Item icon={SquarePen} onClick={handleRepoNewChat}>
                        {repoNewChatLabel}
                      </ContextMenu.Item>
                      {hasRepoSecondaryMenuActions ? <ContextMenu.Separator /> : null}
                    </>
                  ) : null}
                  {onMarkSectionRead ? (
                    <SidebarSectionReadItem
                      contextMenu
                      onMarkSectionRead={onMarkSectionRead}
                      getUnreadIds={() => unreadSessionRowIds(group.sessions)}
                    />
                  ) : null}
                  {onViewRepoPullRequests ? (
                    <ContextMenu.Item
                      icon={GitPullRequest}
                      onClick={() => onViewRepoPullRequests(repoFullName)}
                    >
                      {t('sidebar.repo.viewPullRequests', 'View Pull Requests')}
                    </ContextMenu.Item>
                  ) : null}
                  {onEditRepoProject ? (
                    <ContextMenu.Item
                      icon={Folders}
                      onClick={() => onEditRepoProject(repoFullName)}
                    >
                      {t(
                        'sidebar.localProjects.editProject',
                        'Combine with other folders or repositories…'
                      )}
                    </ContextMenu.Item>
                  ) : null}
                  {onArchiveRepoChats ? (
                    <ContextMenu.Item
                      icon={Archive}
                      disabled={group.sessions.length === 0}
                      onClick={() => onArchiveRepoChats(group.sessions.map((row) => row.sessionId))}
                    >
                      {t('sidebar.localProjects.archiveChats', 'Archive chats')}
                    </ContextMenu.Item>
                  ) : null}
                </ContextMenu.Content>
              </ContextMenu.Root>
            );
          })()}

          {resolvedTrailingContent}

          {canCreateNew && !showRepoNewChatButton && (
            <button
              type="button"
              {...stylex.props(rowStyles.groupNewButton, rowStyles.groupControlReveal)}
              aria-label={t('sessions.sidebar.newSessionInGroup', 'New session')}
              onClick={() => onNew?.(group.repoFullName ?? undefined)}
            >
              <Plus {...stylex.props(rowStyles.smallGlyph)} />
            </button>
          )}

          {showChatsMenu ? (
            <SidebarSectionHeaderEnd
              menu={
                <SidebarSectionMenu
                  onMarkSectionRead={onMarkSectionRead}
                  getUnreadIds={() => unreadSessionRowIds(group.sessions)}
                />
              }
              action={headerAction}
              activityMark={
                collapsedActivity && <SidebarGroupActivityMark activity={collapsedActivity} />
              }
              onToggle={onToggleChatsCollapsed}
            />
          ) : headerAction ? (
            <div {...stylex.props(rowStyles.groupAction)}>{headerAction}</div>
          ) : null}
        </div>
      )}
      {!group.collapsed && (
        <div className={SIDEBAR_ROW_LIST_CLASS}>
          {(() => {
            const treeGroups: {
              rootId: string;
              nodes: [number, (typeof visibleNodes)[number]][];
            }[] = [];
            visibleNodes.forEach((node, nodeIndex) => {
              const last = treeGroups[treeGroups.length - 1];
              if (node.depth === 0 || !last) {
                treeGroups.push({ rootId: node.item.sessionId, nodes: [[nodeIndex, node]] });
              } else {
                last.nodes.push([nodeIndex, node]);
              }
            });
            const renderRow = (node: (typeof visibleNodes)[number], nodeIndex: number) => (
              <SessionGroupRow
                key={node.item.sessionId}
                node={node}
                isSelected={node.item.sessionId === selectedSessionId}
                groupKind={group.kind}
                groupRepoFullName={group.repoFullName}
                groupRepoProvider={group.repoProvider}
                showTreeGutter={showTreeGutter}
                followsOpener={visibleNodes[nodeIndex - 1]?.depth === 0}
                isMobile={isMobile}
                moreActionsLabel={moreActionsLabel}
                beginRename={beginRename}
                beginCustomSnooze={beginCustomSnooze}
                foldedChildrenActivity={foldedChildrenActivityById.get(node.id) ?? null}
                onSelectSession={onSelectSession}
                onNavigateSessionTab={onNavigateSessionTab}
                onArchiveSession={onArchiveSession}
                onSnoozeSession={onSnoozeSession}
                onSettleSession={onSettleSession}
                onMarkSessionUnread={onMarkSessionUnread}
                onRenameSession={onRenameSession}
                onSetSessionParentConversation={onSetSessionParentConversation}
                onTogglePinSession={onTogglePinSession}
                pinSectionMenu={pinSectionMenu}
                onCopySessionUrl={onCopySessionUrl}
                onShareSessionWithTeam={onShareSessionWithTeam}
                onHandSessionToBot={onHandSessionToBot}
                onOpenPullRequest={onOpenPullRequest}
                onToggleOpenedBySessions={onToggleOpenedBySessions}
                onPrefetchSession={onPrefetchSession}
                onCancelPrefetchSession={onCancelPrefetchSession}
                getSessionHref={getSessionHref}
                archiveTooltipLabel={archiveTooltipLabel}
                archiveActionLabel={archiveActionLabel}
                archiveConfirmLabel={archiveConfirmLabel}
                contextMenuLabels={contextMenuLabels}
              />
            );
            return treeGroups.map((treeGroup) =>
              treeGroup.nodes.length > 1 ? (
                <div
                  key={treeGroup.rootId}
                  data-session-tree-group={treeGroup.rootId}
                  {...stylex.props(
                    rowStyles.treeGroup,
                    showTreeGutter && rowStyles.treeGroupGutter
                  )}
                >
                  {treeGroup.nodes.map(([nodeIndex, node]) => renderRow(node, nodeIndex))}
                </div>
              ) : (
                renderRow(treeGroup.nodes[0]![1], treeGroup.nodes[0]![0])
              )
            );
          })()}
          {canRevealRows && hasMoreRows && (
            <SidebarShowMoreButton
              data-id={`show-more:${group.key}`}
              data-scope-item="row"
              data-sidebar-show-more={group.key}
              label={showMoreLabel}
              isMobile={isMobile}
              onClick={() => onShowMore?.(group.key)}
            />
          )}
          {canRevealRows && revealedRows > 0 && (
            <SidebarShowMoreButton
              data-id={`show-less:${group.key}`}
              data-scope-item="row"
              data-sidebar-show-less={group.key}
              label={showLessLabel}
              isMobile={isMobile}
              onClick={() => onShowLess?.(group.key)}
            />
          )}
        </div>
      )}
      <RenameSessionDialog
        target={renameTarget}
        onClose={() => setRenameTarget(null)}
        onRename={(sessionId, nextTitle) => onRenameSession?.(sessionId, nextTitle)}
      />
      <CustomSnoozeDialog
        target={customSnoozeTarget}
        now={new Date()}
        onClose={() => setCustomSnoozeTarget(null)}
        onConfirm={(sessionId, snoozedUntil) => onSnoozeSession?.(sessionId, snoozedUntil)}
      />
    </div>
  );
}, sessionGroupPropsEqual);

/**
 * A Project group that can be dragged within its section. The handle sits
 * among the row's hover controls, where a local project keeps its own.
 */
const SortableProjectGroupSection = memo(function SortableProjectGroupSection({
  group,
  canReorder,
  ...props
}: Omit<SessionGroupSectionProps, 'dragHandle' | 'trailingContent'> & {
  canReorder: boolean;
}) {
  const { t } = useTranslation();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: group.key, disabled: !canReorder });
  const constrainedTransform = transform ? { ...transform, x: 0, scaleX: 1, scaleY: 1 } : null;
  const dragHandle = canReorder ? (
    <button
      type="button"
      ref={setActivatorNodeRef}
      className={cn(
        SIDEBAR_HOVER_ACTION_CLASS,
        stylex.props(rowStyles.projectDragHandle).className
      )}
      aria-label={t('sidebar.projectGroups.reorder', 'Reorder project group')}
      {...attributes}
      {...listeners}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <GripVertical {...stylex.props(rowStyles.projectSmallGlyph)} />
    </button>
  ) : undefined;

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(constrainedTransform), transition }}
      {...stylex.props(rowStyles.projectSortable, isDragging && rowStyles.projectDragging)}
    >
      <SessionGroupSection {...props} group={group} dragHandle={dragHandle} />
    </div>
  );
}, sessionGroupPropsEqual);

const SortableRepoGroupSection = memo(function SortableRepoGroupSection({
  group,
  canReorderRepos,
  ...props
}: Omit<SessionGroupSectionProps, 'dragHandle' | 'trailingContent'> & {
  group: SessionRowGroup & { kind: 'repo'; repoFullName: string };
  canReorderRepos: boolean;
}) {
  const { t } = useTranslation();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: group.key, disabled: !canReorderRepos });

  const constrainedTransform = transform
    ? {
        ...transform,
        x: 0,
        scaleX: 1,
        scaleY: 1,
      }
    : null;

  const style = {
    transform: CSS.Transform.toString(constrainedTransform),
    transition,
  };

  const dragHandle = canReorderRepos ? (
    <button
      type="button"
      ref={setActivatorNodeRef}
      {...stylex.props(rowStyles.dragHandle, rowStyles.groupControlReveal)}
      aria-label={t('sessions.sidebar.reorderRepo', 'Reorder repo')}
      {...attributes}
      {...listeners}
    >
      <GripVertical {...stylex.props(rowStyles.smallGlyph)} />
    </button>
  ) : null;
  const trailingContent = dragHandle;

  return (
    <div
      ref={setNodeRef}
      style={style}
      // The group spacing lives on this sortable wrapper: inside it the section
      // is always `:last-child`, so its own `last:mb-0` would erase the gap.
      {...stylex.props(
        rowStyles.fullWidth,
        group.collapsed ? rowStyles.groupSpacingCollapsed : rowStyles.groupSpacing,
        isDragging && rowStyles.dragging
      )}
      data-repo-full-name={group.repoFullName}
    >
      <SessionGroupSection
        {...props}
        group={group}
        dragHandle={dragHandle}
        trailingContent={trailingContent}
      />
    </div>
  );
}, sessionGroupPropsEqual);

/**
 * Space after a sidebar group (a repo, Chats, a machine's projects): 12px when
 * expanded, at least twice the 1–2px rhythm between rows inside a group, so
 * groups separate by space alone. Collapsed headers stack more tightly.
 */
export const getSidebarGroupSpacingClass = (collapsed: boolean | undefined) =>
  stylex.props(collapsed ? rowStyles.groupSpacingCollapsed : rowStyles.groupSpacing).className;

const SESSION_HOVER_PREFETCH_DEBOUNCE_MS = 100;

export const SessionList = memo(function SessionList({
  sessions,
  repos,
  projectGroups,
  onToggleProjectGroupCollapsed,
  onNewInProjectGroup,
  onOpenProjectGroupSettings,
  onDeleteProjectGroup,
  onArchiveProjectGroupChats,
  onMoveProjectGroup,
  onEditRepoProject,
  onViewRepoPullRequests,
  onArchiveRepoChats,
  onMarkSectionRead,
  isLoading = false,
  chatsCollapsed = false,
  selectedSessionId,
  activeGroupKey,
  className,
  onSelect,
  onSelectSession,
  onNavigateSessionTab,
  onToggleRepoCollapsed,
  onToggleChatsCollapsed,
  onArchiveSession,
  onSnoozeSession,
  onSettleSession,
  onMarkSessionUnread,
  onRenameSession,
  onSetSessionParentConversation,
  onTogglePinSession,
  pinSectionMenu,
  onCopySessionUrl,
  onShareSessionWithTeam,
  onHandSessionToBot,
  onNew,
  onMoveRepo,
  onOpenPullRequest,
  onNavigateToNewSession,
  getSessionHref,
  headerAction,
  emptyState,
  sectionHeader,
}: SessionListProps) {
  const { t } = useTranslation();
  const store = useStore();
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelSessionPrefetch = useCallback(() => {
    if (prefetchTimerRef.current !== null) {
      clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
  }, []);
  const scheduleSessionPrefetch = useCallback(
    (sessionId: string) => {
      cancelSessionPrefetch();
      prefetchTimerRef.current = setTimeout(() => {
        prefetchTimerRef.current = null;
        void preloadSessionDetail().catch(() => {});
        store.get(activeWorkspaceRuntimeAtom)?.requestSessionPrefetch?.(sessionId as SessionId);
      }, SESSION_HOVER_PREFETCH_DEBOUNCE_MS);
    },
    [cancelSessionPrefetch, store]
  );
  useEffect(() => cancelSessionPrefetch, [cancelSessionPrefetch]);
  const archiveTooltipLabel = t('sessions.archive', 'Archive session');
  const archiveActionLabel = t('archive.title', 'Archive');
  const archiveConfirmLabel = t('common.confirm', 'Confirm');
  const contextMenuLabels: ContextMenuLabels = useMemo(
    () => ({
      openPr: t('sessions.contextMenu.openPr', 'Open Pull Request'),
      rename: t('sessions.contextMenu.rename', 'Rename'),
      pin: t('sessions.contextMenu.pin', 'Pin Session'),
      unpin: t('sessions.contextMenu.unpin', 'Unpin Session'),
      archive: t('sessions.contextMenu.archive', 'Archive Session'),
      settle: t('sessions.contextMenu.settle', 'Settle'),
      markUnread: t('sessions.contextMenu.markUnread', 'Mark as unread'),
      copyUrl: t('sessions.contextMenu.copyUrl', 'Copy Session URL'),
      shareWithTeam: t('sessions.sharing.shareWithTeam', 'Share with team…'),
      onlyOwnerCanShare: t('sessions.sharing.onlyOwnerCanShare', 'Only the device owner can share'),
      registerDeviceToShare: t(
        'sessions.sharing.registerDeviceToShare',
        'Register this device before sharing'
      ),
      loadingSharing: t('sessions.sharing.loadingAction', 'Checking sharing…'),
      copyBranch: t('sessions.contextMenu.copyBranch', 'Copy Current Branch'),
      goToOpenerSession: t('sessions.contextMenu.goToOpenerSession', 'Go to Opener Session'),
      handToBot: t('bot.handover.action', 'Hand to Bot'),
    }),
    [t]
  );
  const isMobile = useIsMobile();
  const chatsGroupLabel = t('sessions.chats', 'Chats');
  const groups = useMemo(
    () => buildGroups(sessions, repos, chatsCollapsed, chatsGroupLabel, projectGroups),
    [sessions, repos, chatsCollapsed, chatsGroupLabel, projectGroups]
  );
  const [revealedRowsByGroup, setRevealedRowsByGroup] = useAtom(sidebarRevealedRowsAtom);
  const collapsedOpenedBySessionIds = useAtomValue(sidebarCollapsedOpenedBySessionsAtom);
  const handleToggleOpenedBySessions = useSetAtom(toggleSidebarCollapsedOpenedBySessionAtom);
  const handleSelect = onSelect ?? onSelectSession;
  const repoIds = useMemo(
    () => groups.filter((group) => group.kind === 'repo').map((group) => group.key),
    [groups]
  );
  const canReorderRepos = typeof onMoveRepo === 'function' && repoIds.length > 1;
  // Only defined groups reorder; a deleted group's leftovers keep their place.
  const projectGroupKeys = useMemo(
    () =>
      groups
        .filter((group) => group.kind === 'projectGroup' && !group.projectGroupRemoved)
        .map((group) => group.key),
    [groups]
  );
  const canReorderProjectGroups =
    typeof onMoveProjectGroup === 'function' && projectGroupKeys.length > 1;
  const sortableIds = useMemo(() => [...repoIds, ...projectGroupKeys], [projectGroupKeys, repoIds]);
  const repoStateByFullName = useMemo(() => {
    const map = new Map<string, SessionListRepoState>();
    for (const repo of repos) {
      const repoFullName = repo.repoFullName.trim();
      if (!repoFullName) continue;
      map.set(repoFullName.toLowerCase(), { repoFullName, collapsed: repo.collapsed });
    }
    return map;
  }, [repos]);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const handleShowMore = useCallback(
    (groupKey: string) => {
      setRevealedRowsByGroup((prev) => {
        return { ...prev, [groupKey]: (prev[groupKey] ?? 0) + MAX_VISIBLE_SESSIONS };
      });
    },
    [setRevealedRowsByGroup]
  );
  const handleShowLess = useCallback(
    (groupKey: string) => {
      setRevealedRowsByGroup((prev) => {
        return { ...prev, [groupKey]: 0 };
      });
    },
    [setRevealedRowsByGroup]
  );

  const resolvedRevealedRowsByGroup = useMemo(
    () => reconcileRevealedRowsByGroups(revealedRowsByGroup, groups),
    [revealedRowsByGroup, groups]
  );

  useLayoutEffect(() => {
    setRevealedRowsByGroup((prev) => {
      return reconcileRevealedRowsByGroups(prev, groups);
    });
  }, [groups, setRevealedRowsByGroup]);

  const pinnedSectionHeader = sectionHeader ? (
    <div className={SIDEBAR_STICKY_SECTION_HEADER_CLASS}>{sectionHeader}</div>
  ) : null;

  if (isLoading && sessions.length === 0) {
    return (
      <div {...stylex.props(rowStyles.listStack)}>
        {pinnedSectionHeader}
        {headerAction ? <div {...stylex.props(rowStyles.listHeader)}>{headerAction}</div> : null}
        <SidebarListSkeleton className={className} />
      </div>
    );
  }

  const handleDragEnd = (event: DragEndEvent) => {
    const activeKey = String(event.active.id);
    if (projectGroupKeys.includes(activeKey)) {
      const overKey = event.over ? String(event.over.id) : null;
      const fromIndex = projectGroupKeys.indexOf(activeKey);
      const toIndex = overKey ? projectGroupKeys.indexOf(overKey) : -1;
      if (!canReorderProjectGroups || toIndex < 0 || fromIndex === toIndex) return;
      const keyToId = new Map(groups.map((group) => [group.key, group.projectId] as const));
      onMoveProjectGroup?.(
        arrayMove(projectGroupKeys, fromIndex, toIndex).flatMap((key) => {
          const id = keyToId.get(key);
          return id ? [id] : [];
        })
      );
      return;
    }
    if (!canReorderRepos) return;
    const overId = event.over?.id;
    if (!overId) return;

    const activeRepoFullName = String(event.active.id);
    const overRepoFullName = String(overId);
    if (activeRepoFullName === overRepoFullName) return;

    const fromIndex = repoIds.indexOf(activeRepoFullName);
    const toIndex = repoIds.indexOf(overRepoFullName);
    if (fromIndex < 0 || toIndex < 0) return;

    const nextRepoFullNames = arrayMove(repoIds, fromIndex, toIndex);
    const nextRepos: SessionListRepoState[] = nextRepoFullNames.map((repoFullName) => {
      const existing = repoStateByFullName.get(repoFullName.toLowerCase());
      return existing
        ? { repoFullName, collapsed: existing.collapsed }
        : { repoFullName, collapsed: false };
    });

    onMoveRepo?.({ activeRepoFullName, overRepoFullName, fromIndex, toIndex, nextRepos });
  };

  if (!groups.length) {
    // Keep the header action reachable even when every group filtered out.
    if (pinnedSectionHeader || headerAction || emptyState) {
      return (
        <div {...stylex.props(rowStyles.listStack)}>
          {pinnedSectionHeader}
          {headerAction ? <div {...stylex.props(rowStyles.listHeader)}>{headerAction}</div> : null}
          {emptyState}
        </div>
      );
    }
    return null;
  }

  return (
    <Tooltip.Provider>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
          <div className={cn(stylex.props(rowStyles.listStack).className, className)}>
            {pinnedSectionHeader}
            {groups.map((group, groupIndex) => {
              const revealedRows = resolvedRevealedRowsByGroup[group.key] ?? 0;
              const groupHeaderAction = groupIndex === 0 ? headerAction : undefined;
              if (group.kind === 'repo' && group.repoFullName) {
                return (
                  <SortableRepoGroupSection
                    key={group.key}
                    group={group as SessionRowGroup & { kind: 'repo'; repoFullName: string }}
                    canReorderRepos={canReorderRepos}
                    headerAction={groupHeaderAction}
                    selectedSessionId={selectedSessionId}
                    activeGroupKey={activeGroupKey}
                    revealedRows={revealedRows}
                    onSelectSession={handleSelect}
                    onNavigateSessionTab={onNavigateSessionTab}
                    onToggleRepoCollapsed={onToggleRepoCollapsed}
                    onToggleChatsCollapsed={onToggleChatsCollapsed}
                    onEditRepoProject={onEditRepoProject}
                    onViewRepoPullRequests={onViewRepoPullRequests}
                    onArchiveRepoChats={onArchiveRepoChats}
                    onMarkSectionRead={onMarkSectionRead}
                    onArchiveSession={onArchiveSession}
                    onSnoozeSession={onSnoozeSession}
                    onSettleSession={onSettleSession}
                    onMarkSessionUnread={onMarkSessionUnread}
                    onRenameSession={onRenameSession}
                    onSetSessionParentConversation={onSetSessionParentConversation}
                    onTogglePinSession={onTogglePinSession}
                    pinSectionMenu={pinSectionMenu}
                    onCopySessionUrl={onCopySessionUrl}
                    onShareSessionWithTeam={onShareSessionWithTeam}
                    onHandSessionToBot={onHandSessionToBot}
                    onNew={onNew}
                    onNavigateToNewSession={onNavigateToNewSession}
                    onOpenPullRequest={onOpenPullRequest}
                    onShowMore={handleShowMore}
                    onShowLess={handleShowLess}
                    collapsedOpenedBySessionIds={collapsedOpenedBySessionIds}
                    onToggleOpenedBySessions={handleToggleOpenedBySessions}
                    onPrefetchSession={scheduleSessionPrefetch}
                    onCancelPrefetchSession={cancelSessionPrefetch}
                    getSessionHref={getSessionHref}
                    archiveTooltipLabel={archiveTooltipLabel}
                    archiveActionLabel={archiveActionLabel}
                    archiveConfirmLabel={archiveConfirmLabel}
                    contextMenuLabels={contextMenuLabels}
                    isMobile={isMobile}
                  />
                );
              }

              const GroupSection =
                group.kind === 'projectGroup' && !group.projectGroupRemoved
                  ? SortableProjectGroupSection
                  : SessionGroupSection;
              return (
                <GroupSection
                  key={group.key}
                  group={group}
                  canReorder={canReorderProjectGroups}
                  onToggleProjectGroupCollapsed={onToggleProjectGroupCollapsed}
                  onNewInProjectGroup={onNewInProjectGroup}
                  onOpenProjectGroupSettings={onOpenProjectGroupSettings}
                  onDeleteProjectGroup={onDeleteProjectGroup}
                  onArchiveProjectGroupChats={onArchiveProjectGroupChats}
                  onMarkSectionRead={onMarkSectionRead}
                  headerAction={groupHeaderAction}
                  selectedSessionId={selectedSessionId}
                  activeGroupKey={activeGroupKey}
                  revealedRows={revealedRows}
                  onSelectSession={handleSelect}
                  onNavigateSessionTab={onNavigateSessionTab}
                  onToggleRepoCollapsed={onToggleRepoCollapsed}
                  onToggleChatsCollapsed={onToggleChatsCollapsed}
                  onArchiveSession={onArchiveSession}
                  onSnoozeSession={onSnoozeSession}
                  onSettleSession={onSettleSession}
                  onMarkSessionUnread={onMarkSessionUnread}
                  onRenameSession={onRenameSession}
                  onSetSessionParentConversation={onSetSessionParentConversation}
                  onTogglePinSession={onTogglePinSession}
                  pinSectionMenu={pinSectionMenu}
                  onCopySessionUrl={onCopySessionUrl}
                  onShareSessionWithTeam={onShareSessionWithTeam}
                  onHandSessionToBot={onHandSessionToBot}
                  onNew={onNew}
                  onNavigateToNewSession={onNavigateToNewSession}
                  onOpenPullRequest={onOpenPullRequest}
                  onShowMore={handleShowMore}
                  onShowLess={handleShowLess}
                  collapsedOpenedBySessionIds={collapsedOpenedBySessionIds}
                  onToggleOpenedBySessions={handleToggleOpenedBySessions}
                  onPrefetchSession={scheduleSessionPrefetch}
                  onCancelPrefetchSession={cancelSessionPrefetch}
                  getSessionHref={getSessionHref}
                  archiveTooltipLabel={archiveTooltipLabel}
                  archiveActionLabel={archiveActionLabel}
                  archiveConfirmLabel={archiveConfirmLabel}
                  contextMenuLabels={contextMenuLabels}
                  isMobile={isMobile}
                />
              );
            })}
          </div>
        </SortableContext>
      </DndContext>
    </Tooltip.Provider>
  );
});
