import {
  sidebarRowHasUnreadMessages,
  type SidebarRowRelationFields,
} from '@/lib/session-opened-by-tree';
import { text } from '@lody/ui/tokens/scales.stylex';
import {
  sidebarSectionHeaderMarker,
  sidebarSectionMenuMarker,
} from './sidebar-section-markers.stylex';
import { sidebar } from './sidebar.tokens.stylex';
import {
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type ReactEventHandler,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import type { SessionRowOpenedByTreeSlot } from './session-row-leading-slot';
export {
  SessionRowLeadingSlot,
  buildSessionRowOpenedByTreeSlot,
  type SessionRowOpenedByTreeSlot,
} from './session-row-leading-slot';
import {
  AlarmClock,
  Check,
  ChevronDown,
  CircleAlert,
  CircleDot,
  CornerLeftUp,
  Github,
  GitBranch,
  GitBranchPlus,
  Hand,
  MoreHorizontal,
  Moon,
  Unlink,
  X,
  type LucideIcon,
} from 'lucide-react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { useWorkingHandOver, WorkingStatusMark } from '@/ui/working-status-mark';
import {
  sessionSendStatusAtomFamily,
  sessionUnsentNewConversationAtomFamily,
} from '@/atoms/session-send-status';
import {
  sessionPrMergeStatusAtomFamily,
  type SessionPrMergePhase,
  type SessionPrMergeStatus,
} from '@/atoms/session-pr-merge-status';
import type { SessionSendState } from '@/lib/session-send-status';
import { formatFileSize } from '@/lib/session-file-presentation';
import type { PrDisplayStatus, SessionPullRequestCiState } from '@lody/shared';
import { ContextMenu, Tooltip } from '@/ui/armed-overlays';
import * as stylex from '@stylexjs/stylex';
import { Badge } from '@lody/ui/badge';
import { mergeableBadgeTheme } from './sidebar-mergeable-badge.stylex';
import { Skeleton } from '@lody/ui/skeleton';
import {
  GitLabIcon,
  getGitHostPresentation,
  resolveGitHostPresentationFromUrl,
  type GitHostIconComponent,
} from '@/lib/git-host-presentation';
import type { GitHostKind } from '@lody/shared';
import { SidebarConfirmArchiveButton } from '@/components/sidebar-confirm-archive-button';
import { isElectronRenderer } from '@/lib/electron';
import { CachedAvatarImg } from '@/components/cached-avatar-img';
import { UserAvatar } from '@/components/user-avatar';
import { WorktreeIcon } from '@/components/icons/worktree-icon';
import { getGitHubOwnerAvatarUrl } from '@/lib/github-avatar';
import { useStableNow } from '@/hooks/use-stable-now';
import { formatCompactRelativeTime, type RelativeTimeValue } from '@/lib/format-relative-time';
import { SidebarShortcutPill, useSidebarRowShortcut } from './sidebar-shortcut-pill';
import { SIDEBAR_ROW_LINE_CLASS, sidebarSurface } from './sidebar-surface';
import { cn } from '@lody/views/lib/cn';
import { withClassName } from '@/lib/stylex';
import { themeColors } from '../style/theme-colors.stylex';
import { themeDuration, themeEasing, themeRadius, themeSpace } from '../style/theme-scale.stylex';

const sendSpin = stylex.keyframes({ to: { transform: 'rotate(360deg)' } });

const GROUP_HOVER = ':is(:where(.group):hover *)';
const GROUP_OPEN = ':is(:where(.group)[data-menu-open] *)';

const rowParts = stylex.create({
  // The trailing edge lines up with the rows' trailing columns: rows center
  // their end icons in a 20px column whose center sits 19px in from the header's
  // right edge (9px padding+border + half a column). An action control (the
  // filter trigger) is a 24px box, so it needs 7px of margin to center its
  // glyph on that axis — 8px would push it 1px right of the rows' icons.
  sectionEnd: { display: 'flex', flexShrink: 0, alignItems: 'center', marginRight: '7px' },
  sectionEndAction: { gap: themeSpace[1] },
  sectionEndMark: { marginRight: '9px' },
  sectionMenu: {
    position: 'relative',
    display: 'flex',
    height: themeSpace[5],
    width: themeSpace[5],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionMenuWide: { width: themeSpace[6] },
  sectionActivity: {
    display: 'inline-flex',
    alignItems: 'center',
    transitionProperty: 'opacity',
    transitionDuration: themeDuration[100],
  },
  sectionActivityHide: {
    opacity: {
      default: 1,
      [stylex.when.ancestor(':hover', sidebarSectionHeaderMarker)]: 0,
      [stylex.when.ancestor(':has(:focus-visible, [data-popup-open])', sidebarSectionMenuMarker)]:
        0,
    },
    pointerEvents: {
      default: 'auto',
      [stylex.when.ancestor(':hover', sidebarSectionHeaderMarker)]: 'none',
      [stylex.when.ancestor(':has(:focus-visible, [data-popup-open])', sidebarSectionMenuMarker)]:
        'none',
    },
  },
  sectionMenuOverlay: {
    position: 'absolute',
    inset: 0,
    zIndex: 10,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },

  menuButton: {
    display: 'flex',
    width: themeSpace[5],
    height: themeSpace[5],
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.sm,
    opacity: 0,
    pointerEvents: 'none',
    outline: { default: null, ':focus-visible': 'none' },
    color: {
      default: 'hsl(var(--sidebar-foreground-muted) / 0.8)',
      ':hover': 'hsl(var(--sidebar-foreground))',
      [GROUP_OPEN]: 'hsl(var(--sidebar-foreground))',
      ':is(:where(.group\\/row)[data-menu-open] *)': 'hsl(var(--sidebar-foreground))',
    },
    boxShadow: {
      default: null,
      ':hover': 'inset 0 0 0 20px hsl(var(--sidebar-foreground) / 0.15)',
      [GROUP_OPEN]: 'inset 0 0 0 20px hsl(var(--sidebar-foreground) / 0.15)',
      ':is(:where(.group\\/row)[data-menu-open] *)':
        'inset 0 0 0 20px hsl(var(--sidebar-foreground) / 0.15)',
    },
    transitionProperty: 'opacity,color,box-shadow',
    transitionDuration: themeDuration[100],
  },
  actionButton: {
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 20,
    display: 'inline-flex',
    width: themeSpace[5],
    height: themeSpace[5],
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.sm,
    color: {
      default: 'hsl(var(--sidebar-foreground-muted) / 0.8)',
      ':hover': 'hsl(var(--sidebar-foreground))',
    },
    opacity: 0,
    pointerEvents: 'none',
    transitionProperty: 'opacity,color,background-color',
    transitionDuration: themeDuration[100],
    outline: { default: null, ':focus-visible': 'none' },
    boxShadow: { default: null, ':focus-visible': '0 0 0 2px hsl(var(--sidebar-ring) / 0.4)' },
  },
  menuSlot: {
    position: 'absolute',
    top: 0,
    zIndex: 20,
    display: 'flex',
    height: themeSpace[5],
    alignItems: 'center',
  },
  menuBeforeArchive: { right: themeSpace[5] },
  menuAtEnd: { right: 0 },
  prAnchor: {
    display: 'inline-flex',
    width: '20px',
    height: '20px',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unsentTitle: { color: sidebar.mutedText },
  groupLabelInk: {
    color: sidebar.mutedText,
  },
  compactPr: { filter: 'saturate(0.55)' },
  prOpen: { color: themeColors.githubOpen },
  prClosed: { color: themeColors.githubClosed },
  prDraft: { color: themeColors.githubDraft },
  prMerged: { color: themeColors.githubMerged },
  prQueued: { color: themeColors.githubQueued },
  reveal: {
    opacity: { default: null, [GROUP_HOVER]: { '@media (hover: hover)': 1 }, [GROUP_OPEN]: 1 },
    pointerEvents: {
      default: null,
      [GROUP_HOVER]: { '@media (hover: hover)': 'auto' },
      [GROUP_OPEN]: 'auto',
      ':focus-visible': 'auto',
    },
  },
  fade: {
    opacity: { default: null, [GROUP_HOVER]: { '@media (hover: hover)': 0 }, [GROUP_OPEN]: 0 },
  },
  chevronReveal: { opacity: { default: null, [GROUP_HOVER]: { '@media (hover: hover)': 1 } } },
  menuPressed: {
    backgroundColor: {
      default: null,
      [GROUP_OPEN]: 'color-mix(in oklab, hsl(var(--muted) / 1) 30%, transparent)',
    },
    color: { default: null, [GROUP_OPEN]: 'hsl(var(--foreground) / 1)' },
  },
  sectionHover: {
    color: {
      default: null,
      ':hover': { '@media (hover: hover)': 'hsl(var(--sidebar-foreground) / 1)' },
    },
  },
  treeFocus: {
    boxShadow: {
      default: null,
      ':has([role="button"]:focus-visible)': 'inset 0 0 0 1px hsl(var(--primary) / 0.5)',
    },
  },
  hoverAction: {
    display: 'inline-flex',
    width: themeSpace[5],
    height: themeSpace[5],
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.sm,
    color: { default: 'hsl(var(--muted-foreground) / 0.7)', ':hover': themeColors.foreground },
    backgroundColor: { default: null, ':hover': 'hsl(var(--muted) / 0.3)' },
    transitionProperty: 'opacity,background-color,color',
    transitionDuration: themeDuration[100],
    transitionTimingFunction: themeEasing['in-out'],
    opacity: {
      default: 0,
      [GROUP_HOVER]: { '@media (hover: hover)': 1 },
      [GROUP_OPEN]: 1,
      ':focus-visible': 1,
    },
    pointerEvents: {
      default: 'none',
      [GROUP_HOVER]: { '@media (hover: hover)': 'auto' },
      [GROUP_OPEN]: 'auto',
      ':focus-visible': 'auto',
    },
  },
  hoverActionFocus: {
    boxShadow: { default: null, ':focus-visible': 'inset 0 0 0 2px hsl(var(--sidebar-ring))' },
  },
  verdictSuccess: { color: themeColors.statusSuccess },
  verdictFailure: { color: themeColors.destructive },
  verdictWarning: { color: themeColors.statusWarning },
  primary: { color: themeColors.primary },
  smallPr: { height: themeSpace[3], width: themeSpace[3] },
  fullPr: { height: themeSpace[3.5], width: themeSpace[3.5] },
  mergedPr: { translate: '1px' },
  shrink: { flexShrink: 0 },
  sendSpinning: {
    animationName: { default: sendSpin, '@media (prefers-reduced-motion: reduce)': 'none' },
    animationDuration: '1.2s',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
  },
  sendShimmer: { display: { default: null, '@media (prefers-reduced-motion: reduce)': 'none' } },
  menuChevron: {
    transitionProperty: 'transform, translate, scale, rotate',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  expanded: { rotate: '0deg' },
  collapsed: { rotate: '-90deg' },
  rowList: { display: 'flex', flexDirection: 'column', gap: '1px' },
  archive: {
    position: 'absolute',
    zIndex: 20,
    right: 0,
    top: 0,
    opacity: 0,
    pointerEvents: 'none',
  },
  endSlot: {
    position: 'relative',
    display: 'flex',
    height: themeSpace[5],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'flex-end',
    pointerEvents: 'none',
  },
  endReserve: { minWidth: themeSpace[5] },
  endReserveMultiple: { minWidth: themeSpace[10] },
  emptySlot: { width: 0 },
  rest: { display: 'flex' },
  restStatus: { width: themeSpace[5], justifyContent: 'center' },
  restFade: {
    transitionProperty: 'opacity',
    transitionDuration: themeDuration[100],
    transitionTimingFunction: themeEasing['in-out'],
  },
  groupActivity: {
    position: 'relative',
    display: 'flex',
    height: themeSpace[5],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  groupActivityWidth: { width: themeSpace[5] },
  sectionButton: {
    position: 'relative',
    display: 'flex',
    height: sidebar.sectionHeaderHeight,
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[1.5],
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[2],
    textAlign: 'left',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    backgroundColor: 'transparent',
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
    boxShadow: { default: null, ':focus-visible': 'none' },
  },
  clickable: { cursor: 'pointer' },
  inert: { cursor: 'default' },
  sectionChevron: {
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    flexShrink: 0,
    color: 'currentColor',
    opacity: 0,
    transitionProperty: 'opacity, translate, scale, rotate',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing.out,
  },
  visibleChevron: { opacity: 1 },
  spacer: { flexGrow: 1, flexShrink: 1, flexBasis: '0%' },
  skeletonHeaderRow: { display: 'flex', height: themeSpace[7], alignItems: 'center' },
  /** The verdict mark of a pull request: a fixed 16px box. */
  prIcon: { width: themeSpace[4], height: themeSpace[4], flexShrink: 0 },
  /** The send ring's own box. */
  sendRing: {
    display: 'flex',
    height: themeSpace[3],
    width: themeSpace[3],
    color: themeColors.primary,
  },
  /** The ring's canvas. */
  sendCanvas: { width: '100%', height: '100%' },
  /** The filled arc of the send ring. */
  sendArc: {
    transitionProperty: 'stroke-dashoffset',
    transitionDuration: themeDuration[300],
    transitionTimingFunction: themeEasing.out,
  },
  /** Under reduced motion the arc does not sweep. */
  sendArcStill: {
    transitionProperty: {
      default: 'stroke-dashoffset',
      '@media (prefers-reduced-motion: reduce)': 'none',
    },
  },
  /** A row's status mark: a fixed box the glyph sits in. */
  statusMark: {
    display: 'flex',
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  destructiveGlyph: { width: themeSpace[3], height: themeSpace[3], color: themeColors.destructive },
  primaryGlyph: { width: themeSpace[3], height: themeSpace[3], color: themeColors.primary },
  idleMark: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[1],
  },
  idleGlyph: { width: themeSpace[3], height: themeSpace[3], color: sidebar.faintText },
  wokenGlyph: {
    width: '13px',
    height: '13px',
    flexShrink: 0,
    color: themeColors.statusWarning,
  },
  warningGlyph: { width: themeSpace[3], height: themeSpace[3], color: themeColors.statusWarning },
  smallGlyph: { width: themeSpace[3], height: themeSpace[3], flexShrink: 0 },
  /** A row's trailing meta: a quiet line that never wraps. */
  trailingMeta: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    color: sidebar.faintText,
  },
  /** A clipped label. */
  clipped: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  /** The owner's avatar in a row's meta line. */
  ownerAvatar: { borderRadius: themeRadius.sm, objectFit: 'cover' },
  /** The branch segment of a row's meta line. */
  branchRow: { display: 'flex', minWidth: 0, alignItems: 'center', gap: themeSpace[1] },
  /** A number that never changes width. */
  tabular: { flexShrink: 0, userSelect: 'none', fontVariantNumeric: 'tabular-nums' },
  /** The tree row's own box. */
  treeRow: {
    display: 'flex',
    height: sidebar.sectionHeaderHeight,
    alignItems: 'center',
    gap: themeSpace[1],
    borderRadius: themeRadius.md,
  },
  /** The tree row's trailing slot. */
  treeAction: { marginRight: themeSpace[2], flexShrink: 0 },
  loadingStatus: {
    position: 'absolute',
    width: 1,
    height: 1,
    padding: 0,
    margin: -1,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
  listStack: { display: 'flex', flexDirection: 'column' },
  listSpacing: { marginBottom: { default: themeSpace[2.5], ':last-child': 0 } },
  /** The tree trunk's own pixel: it owns the list's 1px gap. */
  treeTrunk: {
    position: 'relative',
    minWidth: 0,
    paddingBottom: '1px',
    marginBottom: '-1px',
  },
  /** A row's meta line. */
  metaLine: { display: 'flex', minWidth: 0, alignItems: 'center', gap: themeSpace[1.5] },
  /** The skeleton: the section's own shape, empty. */
  skeletonSection: { display: 'flex', flexDirection: 'column', gap: themeSpace[0.5] },
  skeletonHeader: {
    position: 'relative',
    display: 'flex',
    height: themeSpace[7],
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    alignItems: 'center',
    gap: themeSpace[1],
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[2],
  },
  skeletonIconBox: {
    display: 'flex',
    height: themeSpace[5],
    width: themeSpace[5],
    flexShrink: 0,
    alignItems: 'center',
  },
  skeletonIcon: { width: themeSpace[3.5], height: themeSpace[3.5], borderRadius: themeRadius.sm },
  skeletonTitle: { height: themeSpace[3], width: '6rem' },
  skeletonRows: { display: 'flex', flexDirection: 'column', gap: '1px' },
  skeletonRow: {
    display: 'flex',
    height: themeSpace[7],
    minWidth: 0,
    alignItems: 'center',
    gap: themeSpace[1.5],
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[2],
  },
  skeletonAvatar: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    borderRadius: themeRadius.full,
  },
  skeletonLine: { height: themeSpace[3], minWidth: 0 },
  skeletonTail: { marginLeft: 'auto', height: themeSpace[3], width: themeSpace[8], flexShrink: 0 },
  showMoreButton: {
    display: 'flex',
    width: '100%',
    userSelect: 'none',
    alignItems: 'center',
    textAlign: 'left',
    cursor: 'pointer',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    color: {
      default: 'hsl(var(--sidebar-foreground-muted) / 0.8)',
      '@media (hover: hover)': { ':hover': themeColors.sidebarHoverForeground },
    },
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': sidebar.hoverFill },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
    boxShadow: { default: null, ':focus-visible': 'none' },
  },
  showMoreGapDesktop: { gap: themeSpace[2] },
  showMoreGapMobile: { gap: themeSpace[1.5] },
  showMoreSpacer: {
    width: themeSpace[3.5],
    flexShrink: 0,
  },
  showMoreLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});

/**
 * Shared building blocks for the single-line sidebar session rows. All three
 * surfaces (Workspace grouping in `task-list.tsx` / `loro-app-sidebar.tsx` and the
 * flat Updated list in `sidebar-updated-task-list.tsx`) render the same anatomy,
 * so the pieces live here once instead of being copied three times.
 *
 * Row anatomy: `[① tree affordance][② author avatar? + title][③ status | mergeable? + worktree? + PR icon? | ⋯ archive]`.
 * The author avatar (`SessionRowAuthorAvatar`) only appears in team ("All Tasks") scope on a
 * multi-member workspace; otherwise the title owns the leading edge of slot ②. The leading slot
 * stays reserved even when empty so flat and nested rows keep one title edge; the ⋯ menu button
 * now reveals in the end slot, immediately before Archive. A local worktree
 * session shows a faint worktree glyph (`SessionRowWorktreeIndicator`) inside the metric cluster,
 * immediately before the PR icon (taking the PR's right-edge spot when there is no PR);
 * GitHub sessions are always worktrees so they never show it. The full
 * repo / folder / worktree session-type detail still lives in the desktop hover info card
 * (`session-info-hover-card.tsx`).
 *
 * The END slot (③) is the row's single status channel: working / waiting / unread
 * REPLACES the whole resting metric cluster there, so an active row reads
 * `[title][status]` and nothing else competes with it. Only a resting row shows
 * metrics, where PR status owns the right edge when present. Line totals stay
 * off the row (hover card only). The ⋯ and Archive actions replace the trailing content on
 * hover, so the row's rightmost mark never shifts. The leading slot (①) is therefore free to
 * ALWAYS draw the opened-by tree: a running or unread child keeps its line and an
 * active opener keeps its disclosure.
 */
export type SidebarRowKind = 'github' | 'gitlab' | 'local' | 'chat';

type PrCiVerdict = 'success' | 'failure' | 'pending' | 'expected';

/**
 * PR + CI use the original 14px PR / 10px verdict-slot geometry. The circular
 * mask removes the PR stroke beneath the verdict without painting a
 * sidebar-colored backdrop. The info bar ContextChip uses this same
 * `SessionPrIcon`. Running uses a static dot and a tighter cutout.
 */
function MaskedPrCiIcon({
  BaseIcon,
  VerdictIcon,
  baseToneClassName,
  verdict,
  className,
}: {
  BaseIcon: GitHostIconComponent;
  VerdictIcon: LucideIcon | null;
  baseToneClassName: string;
  verdict: PrCiVerdict;
  className?: string;
}) {
  const maskId = `pr-ci-${verdict}-${useId().replaceAll(':', '')}`;
  const isRunning = verdict === 'pending';
  const verdictToneClassName = stylex.props(
    verdict === 'success'
      ? rowParts.verdictSuccess
      : verdict === 'failure'
        ? rowParts.verdictFailure
        : rowParts.verdictWarning
  ).className;

  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={cn(stylex.props(rowParts.prIcon).className, className)}
      data-pr-ci-verdict={verdict}
      aria-hidden="true"
    >
      <mask
        id={maskId}
        x="0"
        y="0"
        width="16"
        height="16"
        maskUnits="userSpaceOnUse"
        maskContentUnits="userSpaceOnUse"
      >
        <rect width="16" height="16" fill="white" />
        <circle cx="12" cy="12" r={isRunning ? 3.75 : 5} fill="black" />
      </mask>

      <g mask={`url(#${maskId})`}>
        <BaseIcon width={14} height={14} strokeWidth={2.25} className={baseToneClassName} />
      </g>
      <g transform="translate(7 7)" data-pr-ci-verdict-slot="">
        {isRunning ? (
          <circle cx="5" cy="5" r="2.5" fill="currentColor" className={verdictToneClassName} />
        ) : VerdictIcon ? (
          <VerdictIcon width={10} height={10} strokeWidth={3} className={verdictToneClassName} />
        ) : null}
      </g>
    </svg>
  );
}

const SEND_RING_RADIUS = 4.25;
const SEND_RING_CIRCUMFERENCE = 2 * Math.PI * SEND_RING_RADIUS;
const SEND_RING_SHIMMER_LENGTH = 5;

/**
 * A local message still uploading: a thin ring that fills with the bytes sent,
 * with a faint highlight sweeping along the filled arc so a ring waiting on the
 * next progress report never reads as a frozen spinner. Without a measurable
 * size the same ring turns with a quarter arc. The turn rides an HTML wrapper,
 * like `@lody/ui`'s Spinner: a rotating svg does not composite at DPR≠1.
 */
export function SessionSendProgressRing({
  progress,
  className,
  xstyle,
}: {
  progress?: number;
  className?: string;
  xstyle?: stylex.StyleXStyles;
}) {
  const known = typeof progress === 'number';
  const filled = known ? Math.min(100, Math.max(4, progress)) : 25;
  const maskId = `session-send-ring-${useId().replace(/:/g, '')}`;
  const arc = {
    cx: '6',
    cy: '6',
    r: SEND_RING_RADIUS,
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeDasharray: SEND_RING_CIRCUMFERENCE,
    strokeDashoffset: SEND_RING_CIRCUMFERENCE * (1 - filled / 100),
    transform: 'rotate(-90 6 6)',
  };
  return (
    <span
      {...withClassName(
        stylex.props(rowParts.sendRing, !known && rowParts.sendSpinning, xstyle),
        className
      )}

      data-session-send-ring={known ? 'determinate' : 'indeterminate'}
    >
      <svg
        viewBox="0 0 12 12"
        {...stylex.props(rowParts.sendCanvas)}
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="6"
          cy="6"
          r={SEND_RING_RADIUS}
          stroke="currentColor"
          strokeOpacity={0.22}
          strokeWidth={1.5}
        />
        <circle
          {...arc}
          stroke="currentColor"
          {...stylex.props(rowParts.sendArc, rowParts.sendArcStill)}
        />
        {known ? (
          <>
            <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="12" height="12">
              <circle {...arc} stroke="white" />
            </mask>
            <circle
              cx="6"
              cy="6"
              r={SEND_RING_RADIUS}
              stroke="white"
              strokeOpacity={0.65}
              strokeWidth={2}
              strokeLinecap="round"
              strokeDasharray={`${SEND_RING_SHIMMER_LENGTH} ${SEND_RING_CIRCUMFERENCE}`}
              transform="rotate(-90 6 6)"
              mask={`url(#${maskId})`}
              {...stylex.props(rowParts.sendShimmer)}
              data-session-send-shimmer=""
            >
              <animate
                attributeName="stroke-dashoffset"
                from={SEND_RING_SHIMMER_LENGTH}
                to={-SEND_RING_CIRCUMFERENCE}
                dur="1.8s"
                repeatCount="indefinite"
              />
            </circle>
          </>
        ) : null}
      </svg>
    </span>
  );
}

/**
 * ③ The 14px status mark, rendered at the row's TRAILING edge inside
 * {@link SidebarRowEndSlot}. Single-mark priority:
 * `sendFailed > waitingPermission > needsAttention > isWorking > sending > hasFailedTurn > hasUnread`. A failed
 * local send outranks everything because nothing else will retry it; live agent activity
 * (`waitingPermission`, `isWorking`) outranks an unseen failed turn so active work in another
 * tab is never masked. Returns `null` when the
 * session is idle and read, which is what lets the end slot fall back to its
 * resting metric cluster (diff / worktree / PR) — a row shows one or the other,
 * never both.
 *
 * It lives at the end rather than at the leading edge so the opened-by tree can
 * own the leading slot unconditionally: before this, an active child had to drop
 * its connector and the nesting silently disappeared exactly on the rows a
 * user watches most.
 */
export function SessionRowStatusIndicator({
  isWaitingPermission,
  needsAttention,
  isWorking,
  hasFailedTurn,
  hasUnreadMessages,
  sendState,
  sendProgress,
  sendLabel,
  prMergePhase,
  prMergeLabel,
  statusLabel,
}: {
  isWaitingPermission?: boolean;
  /** Something Lody ran for this session stopped and needs the person (Auto delivery). */
  needsAttention?: boolean;
  isWorking?: boolean;
  /** Latest finished turn failed and has not been closed or viewed yet. */
  hasFailedTurn?: boolean;
  hasUnreadMessages?: boolean;
  /** Renderer-local state of this session's held (in-memory) sends. */
  sendState?: SessionSendState | null;
  /** 0–100; omitted when the upload has no measurable size. */
  sendProgress?: number;
  /** Spoken name of the send mark ("Sending · 12.4 MB / 38.0 MB"). */
  sendLabel?: string;
  prMergePhase?: Exclude<SessionPrMergePhase, 'merged'> | null;
  prMergeLabel?: string;
  /** Fallback accessible label & hover title (e.g. folded children summary). */
  statusLabel?: string;
}) {
  let icon: ReactNode = null;
  let label: string | undefined;
  let showingFailedTurn = false;

  if (sendState === 'failed') {
    icon = <CircleAlert {...stylex.props(rowParts.destructiveGlyph)} strokeWidth={2.25} />;
    label = sendLabel ?? statusLabel;
  } else if (prMergePhase === 'failed') {
    icon = <CircleAlert {...stylex.props(rowParts.destructiveGlyph)} strokeWidth={2.25} />;
    label = prMergeLabel ?? statusLabel;
  } else if (isWaitingPermission === true) {
    icon = <Hand {...stylex.props(rowParts.primaryGlyph)} />;
    label = statusLabel;
  } else if (needsAttention === true && isWorking !== true) {
    icon = <CircleAlert {...stylex.props(rowParts.warningGlyph)} strokeWidth={2.25} />;
    label = statusLabel;
  } else if (isWorking !== true && sendState === 'sending') {
    icon = <SessionSendProgressRing progress={sendProgress} />;
    label = sendLabel ?? statusLabel;
  } else if (isWorking !== true && prMergePhase === 'merging') {
    icon = <SessionSendProgressRing xstyle={rowParts.prMerged} />;
    label = prMergeLabel ?? statusLabel;
  } else if (isWorking === true) {
    // Working grid, the working → unread "done" transition, and the unread dot
    // are one component so it stays mounted across that change and can see it.
    icon = (
      <WorkingStatusMark
        working={true}
        unread={hasUnreadMessages === true}
        {...stylex.props(rowParts.primary)}
      />
    );
    label = statusLabel;
  } else if (hasFailedTurn === true) {
    icon = <CircleAlert {...stylex.props(rowParts.destructiveGlyph)} strokeWidth={2.25} />;
    label = statusLabel;
    showingFailedTurn = true;
  } else if (hasUnreadMessages === true) {
    icon = <WorkingStatusMark working={false} unread={true} {...stylex.props(rowParts.primary)} />;
    label = statusLabel;
  }

  if (!icon) return null;

  return (
    <div
      data-session-row-indicator=""
      data-session-send-state={sendState ?? undefined}
      data-session-pr-merge-phase={prMergePhase ?? undefined}
      data-session-failed-turn={showingFailedTurn ? '' : undefined}
      role={label ? 'img' : undefined}
      aria-label={label}
      title={label}
      {...stylex.props(rowParts.statusMark)}
    >
      {icon}
    </div>
  );
}

/** True when {@link SessionRowStatusIndicator} would draw a mark for this row. */
function hasSessionRowStatus({
  isWaitingPermission,
  needsAttention,
  isWorking,
  hasFailedTurn,
  hasUnreadMessages,
  sendState,
  prMergePhase,
}: SessionRowStatusFlags & {
  needsAttention?: boolean;
  hasFailedTurn?: boolean;
  prMergePhase?: Exclude<SessionPrMergePhase, 'merged'> | null;
}): boolean {
  return Boolean(
    isWaitingPermission ||
    needsAttention ||
    isWorking ||
    hasFailedTurn ||
    hasUnreadMessages ||
    sendState ||
    prMergePhase
  );
}

function useSessionPrMergeLabel(status: SessionPrMergeStatus | null): string | undefined {
  const { t } = useTranslation();
  if (!status || status.phase === 'merged') return undefined;
  if (status.phase === 'merging') {
    return status.prNumber
      ? t('sessions.prMergeStatus.mergingNumber', 'Merging PR #{{number}}…', {
          number: status.prNumber,
        })
      : t('sessions.prMergeStatus.merging', 'Merging PR…');
  }
  const base = status.prNumber
    ? t('sessions.prMergeStatus.failedNumber', 'Failed to merge PR #{{number}}', {
        number: status.prNumber,
      })
    : t('sessions.prMergeStatus.failed', 'Failed to merge PR');
  return status.error ? `${base}: ${status.error}` : base;
}

/**
 * The spoken name of a row's send mark. Sizes are shown only while bytes are
 * measurable; a text-only message is simply "Sending".
 */
function useSessionSendLabel(
  status: { state: SessionSendState; sentBytes: number; totalBytes: number } | null
) {
  const { t } = useTranslation();
  if (!status) return undefined;
  if (status.state === 'failed') return t('sessions.sendStatus.failed');
  if (status.totalBytes <= 0) return t('sessions.sendStatus.sendingWithoutSize');
  return t('sessions.sendStatus.sending', {
    sent: formatFileSize(status.sentBytes),
    total: formatFileSize(status.totalBytes),
  });
}

/**
 * True while a new conversation's first message is not in history yet. The row
 * title reads muted until then; the conversation exists only on this device.
 */
export function useSessionUnsentNewConversation(sessionId: string | undefined): boolean {
  return useAtomValue(sessionUnsentNewConversationAtomFamily(sessionId ?? ''));
}

/** Title colour for a row whose conversation has not been sent yet. */
export const SIDEBAR_UNSENT_TITLE_CLASS = stylex.props(rowParts.unsentTitle).className ?? '';

/** A row title span that mutes itself while its conversation is unsent. */
export function SidebarSessionTitleText({
  sessionId,
  selected,
  className,
  children,
}: {
  sessionId: string;
  selected: boolean;
  className?: string;
  children: ReactNode;
}) {
  const isUnsent = useSessionUnsentNewConversation(sessionId);
  return (
    <span className={cn(className, isUnsent && !selected && SIDEBAR_UNSENT_TITLE_CLASS)}>
      {children}
    </span>
  );
}

/**
 * ③ The PR status icon shown in the final slot (colored, non-interactive —
 * opening the PR is handled by the row context menu + info card). Sidebar rows
 * pass `compact` so the mark stays below the title's weight; the info bar and
 * mobile row keep the full 14px size.
 *
 * The mobile conversation row (`mobile/mobile-project-screen.tsx`) renders this
 * same component at the end of its own metric cluster, so PR status tone and the
 * CI verdict badge read identically on both platforms.
 */
/** A filter, not opacity: the mark keeps its full lightness, only its hue is muted. */
const SIDEBAR_PR_ICON_COMPACT_CLASS = stylex.props(rowParts.compactPr).className;

export function SessionPrIcon({
  prStatus,
  prCiState,
  provider,
  prUrl,
  compact = false,
  className,
}: {
  prStatus: PrDisplayStatus;
  prCiState?: SessionPullRequestCiState | null;
  provider?: GitHostKind | null;
  prUrl?: string | null;
  /**
   * Sidebar rows: a 12px mark (14px with a CI verdict) at reduced saturation, so
   * the GitHub status hues stay readable without outshining the titles.
   */
  compact?: boolean;
  className?: string;
}) {
  const presentation = provider
    ? getGitHostPresentation(provider)
    : resolveGitHostPresentationFromUrl(prUrl);
  const meta = presentation.getStatusVisual(prStatus);
  const BaseIcon = meta.icon;
  const toneClassName =
    stylex.props(
      prStatus === 'merged'
        ? rowParts.prMerged
        : prStatus === 'closed'
          ? rowParts.prClosed
          : prStatus === 'draft'
            ? rowParts.prDraft
            : prStatus === 'queued'
              ? rowParts.prQueued
              : rowParts.prOpen
    ).className ?? '';
  const verdict: PrCiVerdict | null =
    prCiState === 's'
      ? 'success'
      : prCiState === 'f' || prCiState === 'e'
        ? 'failure'
        : prCiState === 'p'
          ? 'pending'
          : prCiState === 'x'
            ? 'expected'
            : null;
  const VerdictIcon =
    verdict === 'success'
      ? Check
      : verdict === 'failure'
        ? X
        : verdict === 'expected'
          ? CircleDot
          : null;

  const mark =
    verdict && (VerdictIcon || verdict === 'pending') ? (
      <MaskedPrCiIcon
        BaseIcon={BaseIcon}
        VerdictIcon={VerdictIcon}
        baseToneClassName={toneClassName}
        verdict={verdict}
        className={cn(
          compact && SIDEBAR_PR_ICON_COMPACT_CLASS,
          compact && stylex.props(rowParts.fullPr).className,
          prStatus === 'merged' && stylex.props(rowParts.mergedPr).className,
          className
        )}
      />
    ) : (
      <BaseIcon
        className={cn(
          stylex.props(compact ? rowParts.smallPr : rowParts.fullPr, rowParts.shrink).className,
          compact && SIDEBAR_PR_ICON_COMPACT_CLASS,
          toneClassName,
          className
        )}
        strokeWidth={2.25}
        aria-hidden="true"
      />
    );

  // Sidebar rows park this mark in `SidebarRowEndSlot`, which right-aligns
  // anything narrower than its reserve (the archive target). A Mergeable
  // pill widens that cluster past the reserve and the mark keeps the trailing
  // edge. Hold the compact mark in a box the same size as the reserve so the
  // pill grows to the left and the mark stays put.
  if (!compact) return mark;
  return (
    <span data-session-pr-icon-anchor="" {...stylex.props(rowParts.prAnchor)}>
      {mark}
    </span>
  );
}

const styles = stylex.create({
  contents: { display: 'contents' },
});

/**
 * Passive readiness marker for an inactive session row. It intentionally owns
 * the former diff-stat slot: once a PR is ready, the next useful sidebar fact
 * is that it can be merged, not how many lines it changes. It is the one
 * status in the row meant to be noticed: a success Badge whose word is the
 * success colour itself (`sidebar-mergeable-badge.stylex.ts`), while the PR
 * icons beside it stay desaturated.
 */
export function SessionMergeablePill() {
  const { t } = useTranslation();
  return (
    // The theme sits on a layout-less wrapper: a Badge reads its tokens from
    // whatever holds it.
    <span {...stylex.props(styles.contents, mergeableBadgeTheme)}>
      <Badge tone="success" data-session-mergeable-pill="">
        {t('sessions.pr.mergeable', 'Mergeable')}
      </Badge>
    </span>
  );
}

/**
 * ② The session author's avatar, shown at the leading edge of the title so a
 * teammate's tasks are identifiable at a glance. It only renders when the caller
 * resolves an `author` — which the sidebar does exclusively in team ("All Tasks")
 * scope on a multi-member workspace — so a solo / My-Tasks view stays avatar-free
 * and the title keeps its normal leading position.
 */
export function SessionRowAuthorAvatar({
  author,
}: {
  author?: { name?: string | null; image?: string | null } | null;
}) {
  if (!author) return null;
  return <UserAvatar user={author} size="small" {...stylex.props(rowParts.shrink)} />;
}

/**
 * A faint worktree glyph shown inside the end slot's metric cluster, sitting to
 * the LEFT of the PR icon — so a worktree
 * session with a PR reads `[diff][worktree][PR]`, and one without a PR keeps the
 * glyph at the right edge where the PR icon would otherwise be. It marks a
 * session running in an isolated git worktree, reusing the same glyph the
 * desktop hover info card leads its branch row with (`session-info-hover-card.tsx`).
 * It is deliberately faint (well below the diff/PR weight) so it stays a quiet
 * ambient marker rather than a status.
 *
 * Only LOCAL-project rows pass a truthy `isWorktree`: GitHub-backed sessions are
 * effectively always worktrees, so the glyph carries no information there and would
 * just be noise — the GitHub row surface (`task-list.tsx`) never renders it, and the
 * mixed Updated list gates it on the local row kind. Renders nothing otherwise.
 */
export function SessionRowWorktreeIndicator({
  isWorktree,
  atEnd = false,
}: {
  isWorktree?: boolean;
  /**
   * The glyph is the cluster's last mark (no PR icon after it). It then takes the
   * PR icon's centred 20px column, so its centre lines up with the PR icons and
   * status marks of the rows around it instead of sitting flush right.
   */
  atEnd?: boolean;
}) {
  const { t } = useTranslation();
  if (!isWorktree) return null;
  const label = t('sessions.infoCard.worktree', 'Worktree');
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <span {...stylex.props(rowParts.trailingMeta, atEnd && rowParts.prAnchor)}>
            <WorktreeIcon {...stylex.props(rowParts.smallGlyph)} aria-label={label} />
          </span>
        }
      />
      <Tooltip.Content>{label}</Tooltip.Content>
    </Tooltip.Root>
  );
}

/**
 * The two opened-by entries every sidebar row's context menu carries, in order:
 * the opener's expand/collapse (same toggle the leading-slot disclosure uses,
 * so the two can never disagree) and the reverse "Go to Opener Session" leg.
 *
 * The reverse leg is deliberately NOT gated on the row being nested: an opener
 * that is archived, in another group, or filtered out leaves the row un-nested,
 * which is exactly when the tree cannot show the link.
 */
export function SessionRowOpenedByMenuItems({
  opener,
  goToOpener,
  goToOpenerLabel,
}: {
  opener?: Extract<SessionRowOpenedByTreeSlot, { kind: 'opener' }> | null;
  /** Omitted when this row has no opener, or the surface cannot navigate. */
  goToOpener?: () => void;
  goToOpenerLabel: string;
}) {
  return (
    <>
      {goToOpener ? (
        <ContextMenu.Item icon={CornerLeftUp} onClick={goToOpener}>
          {goToOpenerLabel}
        </ContextMenu.Item>
      ) : null}
      {opener ? (
        <ContextMenu.Item
          icon={
            <ChevronDown
              {...stylex.props(
                rowParts.menuChevron,
                opener.expanded ? rowParts.expanded : rowParts.collapsed
              )}
            />
          }
          onClick={opener.onToggle}
        >
          {opener.label}
        </ContextMenu.Item>
      ) : null}
    </>
  );
}

/**
 * Context-menu actions for adjusting a root conversation's logical parent
 * (`SessionMeta.parentConversationId`): attach/change parent via the picker
 * dialog, or detach an attached conversation as standalone.
 */
export function SessionRowParentMenuItems({
  hasParent,
  onSetParent,
  onDetachParent,
}: {
  hasParent: boolean;
  onSetParent?: () => void;
  onDetachParent?: () => void;
}) {
  const { t } = useTranslation();
  if (!onSetParent && !(hasParent && onDetachParent)) return null;
  return (
    <>
      {onSetParent ? (
        <ContextMenu.Item icon={GitBranchPlus} onClick={onSetParent}>
          {hasParent
            ? t('sessions.contextMenu.changeParentConversation', 'Change parent conversation…')
            : t('sessions.contextMenu.setParentConversation', 'Set parent conversation…')}
        </ContextMenu.Item>
      ) : null}
      {hasParent && onDetachParent ? (
        <ContextMenu.Item icon={Unlink} onClick={onDetachParent}>
          {t('sessions.contextMenu.detachFromParent', 'Detach as standalone')}
        </ContextMenu.Item>
      ) : null}
    </>
  );
}

/**
 * The container of a sidebar session-row list. A workspace sidebar can mount
 * hundreds of rows (244 in one "Chats" group, 94% of the page's DOM) while a
 * dozen are visible. `content-visibility: auto` lets the browser skip style,
 * layout and paint for rows scrolled out of the sidebar: a full-app restyle
 * measured 25ms before and 8.6ms after. Rows must keep drawing inside their own
 * box (focus rings are `ring-inset`), because the property also applies paint
 * containment. The rule lives in `style/index.css` (`sidebar-row-list`).
 */
export const SIDEBAR_ROW_LIST_CLASS = `${stylex.props(rowParts.rowList).className} sidebar-row-list`;

/**
 * A project-like row's hover controls (⋯, new chat, drag handle): hidden until
 * the row is hovered or its menu is open. Shared by local projects and
 * Project groups so the two rows behave alike.
 */
export const SIDEBAR_HOVER_ACTION_CLASS = stylex.props(
  rowParts.hoverAction,
  rowParts.hoverActionFocus
).className;

/**
 * The trigger itself stays pressed-looking while its menu is open, not just the
 * row around it. Only the ⋯ opens a menu — the compose button beside it does not.
 */
export const SIDEBAR_MENU_TRIGGER_OPEN_CLASS = stylex.props(rowParts.menuPressed).className;

/**
 * Marks one flat-list row with opened-by tree depth. `gutter={false}` leaves
 * a list with no nesting untouched. Connectors live in the leading slot.
 */
export function SessionOpenedByTreeRow({
  depth,
  gutter,
  children,
}: {
  depth: 0 | 1;
  /** False when the list has no nesting at all: renders children untouched. */
  gutter: boolean;
  children: ReactNode;
}) {
  if (!gutter) return <>{children}</>;
  return (
    <div
      // Every direct child of a row list is paint-contained (`sidebar-row-list`),
      // so a trunk cannot draw into the list's 1px `gap-px`: the line broke there
      // at every row. The wrapper owns that pixel as its own padding and gives it
      // back with a negative margin, so the pitch is unchanged and the trunk's last
      // pixel lands inside the box that clips it.
      {...stylex.props(rowParts.treeTrunk)}
      data-session-tree-depth={depth}
      data-session-tree-indent={depth === 1 ? 'child' : undefined}
    >
      {children}
    </div>
  );
}

/**
 * ③ The hover-revealed ⋯ action. It opens the row's ordinary right-click menu from
 * a left click by re-dispatching `contextmenu` at its own corner, so the button and
 * the right-click gesture can never diverge. `SidebarRowEndSlot` reserves its own
 * 20px column left of Archive, so the trigger sits on the row's own fill with the
 * title already truncated before it. The pressed tint is an inset shadow.
 */
export function SessionRowMenuButton({
  label,
  /** Which group's hover reveals the button — e.g. 'group-hover/row:...' for named groups. */
  revealClassName = stylex.props(rowParts.reveal).className,
}: {
  label: string;
  revealClassName?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={(event) => {
        // Open the row's existing right-click menu from a left click on ⋯.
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
      className={cn(stylex.props(rowParts.menuButton).className, revealClassName)}
    >
      <MoreHorizontal {...stylex.props(rowParts.fullPr)} />
    </button>
  );
}

export type SidebarArchiveSession = (sessionId: string, options?: { confirm?: boolean }) => void;

export function sessionRowArchiveProps(sessionId: string, archive: SidebarArchiveSession) {
  if (!isElectronRenderer()) return;
  const isRowMiddleClick = (event: React.MouseEvent) =>
    event.button === 1 &&
    !event.defaultPrevented &&
    event.target instanceof Element &&
    event.target.closest(
      '[data-sidebar-session-id], button, a, input, textarea, select, [role="button"], [role="link"], [contenteditable]'
    ) === event.currentTarget;
  return {
    onMouseDown(event: React.MouseEvent) {
      if (isRowMiddleClick(event)) event.preventDefault();
    },
    onAuxClick(event: React.MouseEvent) {
      if (!isRowMiddleClick(event)) return;
      event.preventDefault();
      archive(sessionId, { confirm: true });
    },
  };
}

/**
 * ③ The hover-revealed archive action. Absolutely pinned to the RIGHT edge of its
 * (relative) trailing container so it always lands in the same fixed spot,
 * replacing whatever sits there at rest (the diff / time, which fades out on
 * hover). The button is absolute so its two-step "Confirm" expansion overlays
 * leftward without shifting the row. Place it inside a `relative` trailing box
 * whose resting content fades via `group-hover:opacity-0`.
 */
export function SidebarRowArchiveButton({
  label,
  confirmLabel,
  onConfirm,
  /** Which group's hover reveals the button — e.g. 'group-hover/row:...' for named groups. */
  revealClassName,
}: {
  label: string;
  confirmLabel: string;
  onConfirm: () => void;
  revealClassName?: string;
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        delay={500}
        render={
          <SidebarConfirmArchiveButton
            label={label}
            confirmLabel={confirmLabel}
            // Override the shared button's confirming-state relative positioning.
            xstyle={rowParts.archive}
            className={revealClassName ?? stylex.props(rowParts.reveal).className}
            onConfirm={onConfirm}
          />
        }
      />
      <Tooltip.Content side="top">{label}</Tooltip.Content>
    </Tooltip.Root>
  );
}

/**
 * A single-click counterpart to {@link SidebarRowArchiveButton} for a
 * non-destructive row action (for example the Status view's "mark as
 * completed"): same right-edge slot and hover reveal, but one press commits —
 * nothing here needs the archive button's two-step confirm.
 */
export function SidebarRowActionButton({
  label,
  icon,
  onConfirm,
  /** Which group's hover reveals the button — e.g. 'group-hover/row:...' for named groups. */
  revealClassName = stylex.props(rowParts.reveal).className,
}: {
  label: string;
  icon: ReactNode;
  onConfirm: () => void;
  revealClassName?: string;
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        delay={500}
        render={
          <button
            type="button"
            aria-label={label}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onConfirm();
            }}
            className={cn(stylex.props(rowParts.actionButton).className, revealClassName)}
          >
            {icon}
          </button>
        }
      />
      <Tooltip.Content side="top">{label}</Tooltip.Content>
    </Tooltip.Root>
  );
}

const EMPTY_IDLE_SET: ReadonlySet<string> = new Set();

/**
 * Conversations that draw the display-only idle mark (Focus or pinned, quiet for
 * seven days, not working and not waiting). `loro-app-sidebar.tsx` syncs it via
 * {@link SidebarIdleSessionsSync} from the shared Status view rule; rows read it
 * per row so idle flips do not re-render unrelated rows.
 */
export const sidebarIdleSessionIdsAtom = atom<ReadonlySet<string>>(EMPTY_IDLE_SET);

/** Leaf sync node so idle-set updates only wake rows whose idle status flipped. */
export function SidebarIdleSessionsSync({
  idleSessionIds,
}: {
  idleSessionIds: ReadonlySet<string>;
}) {
  const setIdleSessionIds = useSetAtom(sidebarIdleSessionIdsAtom);
  useLayoutEffect(() => {
    setIdleSessionIds(idleSessionIds);
  }, [idleSessionIds, setIdleSessionIds]);
  useLayoutEffect(
    () => () => {
      setIdleSessionIds(EMPTY_IDLE_SET);
    },
    [setIdleSessionIds]
  );
  return null;
}

function useSidebarRowIdle(sessionId?: string): boolean {
  return useAtomValue(
    useMemo(
      () => atom((get) => Boolean(sessionId && get(sidebarIdleSessionIdsAtom).has(sessionId))),
      [sessionId]
    )
  );
}

/** The low-emphasis idle mark: a faint moon left of the row's resting content. */
export function SessionRowIdleMark({
  atEnd = false,
}: {
  /**
   * The glyph is the cluster's last mark (no resting metrics after it). It then
   * takes the PR icon's centred 20px column, so its centre lines up with the PR
   * icons, worktree glyphs, and status marks of the rows around it instead of
   * sitting flush right.
   */
  atEnd?: boolean;
} = {}) {
  const { t } = useTranslation();
  return (
    <span
      data-session-idle=""
      role="img"
      aria-label={t('sidebar.status.idle', 'Idle')}
      title={t('sidebar.status.idleHint', 'Quiet for 7 days')}
      {...stylex.props(atEnd ? rowParts.prAnchor : rowParts.statusMark)}
    >
      <Moon {...stylex.props(rowParts.idleGlyph)} aria-hidden="true" />
    </span>
  );
}

/**
 * Conversations that draw the quiet woken alarm mark (expired snooze within 24h,
 * not yet opened or manually placed). Mirrors `sidebarIdleSessionIdsAtom`.
 */
export const sidebarWokenSessionIdsAtom = atom<ReadonlySet<string>>(EMPTY_IDLE_SET);

/** Leaf sync node so woken-set updates only wake rows whose woken state flipped. */
export function SidebarWokenSessionsSync({
  wokenSessionIds,
}: {
  wokenSessionIds: ReadonlySet<string>;
}) {
  const setWokenSessionIds = useSetAtom(sidebarWokenSessionIdsAtom);
  useLayoutEffect(() => {
    setWokenSessionIds(wokenSessionIds);
  }, [wokenSessionIds, setWokenSessionIds]);
  useLayoutEffect(
    () => () => {
      setWokenSessionIds(EMPTY_IDLE_SET);
    },
    [setWokenSessionIds]
  );
  return null;
}

function useSidebarRowWoken(sessionId?: string): boolean {
  return useAtomValue(
    useMemo(
      () => atom((get) => Boolean(sessionId && get(sidebarWokenSessionIdsAtom).has(sessionId))),
      [sessionId]
    )
  );
}

/** The quiet amber alarm-clock mark shown after a snooze expires. */
export function SessionRowWokenMark({ atEnd = false }: { atEnd?: boolean } = {}) {
  const { t } = useTranslation();
  const label = t('sidebar.status.woken', 'Returned from snooze');
  return (
    <span
      data-session-woken=""
      role="img"
      aria-label={label}
      title={label}
      {...stylex.props(atEnd ? rowParts.prAnchor : rowParts.statusMark)}
    >
      <AlarmClock {...stylex.props(rowParts.wokenGlyph)} aria-hidden="true" />
    </span>
  );
}

/**
 * ③ The final slot at the row's right edge, and the row's ONE status channel.
 *
 * A working / waiting / unread session shows only its status mark here: the
 * resting content (`Mergeable`, worktree glyph, PR icon, time) is
 * dropped for as long as the status lasts. That is deliberate — the status is the
 * fact the user is watching, the metrics are still one hover away in the desktop
 * info card, and collapsing them keeps the right edge to a single 14px mark
 * instead of a cluster that competes with it and eats the title.
 *
 * The hover actions (the ⋯ menu, then Archive) are absolutely overlaid on hover, so a
 * wide rest cluster never causes layout movement. The slot reserves one 20px
 * column per action even when no rest content shows, so the ⋯ stays inside the
 * row's trailing edge instead of overlaying the title. The slot paints no fill
 * of its own: the title is a flex sibling that truncates before it, so the
 * actions sit directly on the row's hover or selection fill.
 */
export function SidebarRowEndSlot({
  sessionId,
  selected = false,
  isWaitingPermission,
  needsAttention,
  isWorking,
  hasFailedTurn,
  hasUnreadMessages,
  foldedChildrenActivity,
  prStatus,
  restIcon,
  menu,
  archive,
  /** Fade the rest icon while hovering (match the row's group, e.g. 'group-hover/row:opacity-0'). */
  fadeClassName = stylex.props(rowParts.fade).className,
}: {
  /**
   * Reads this session's local send status here, in the leaf, so upload
   * progress re-renders only the slot and never the memoized row around it.
   */
  sessionId?: string;
  /** Whether the hosting row is currently selected, used to tune pill contrast. */
  selected?: boolean;
  isWaitingPermission?: boolean;
  needsAttention?: boolean;
  isWorking?: boolean;
  hasFailedTurn?: boolean;
  hasUnreadMessages?: boolean;
  /** Status of hidden sub-conversations when this opener row is folded. */
  foldedChildrenActivity?: SidebarGroupActivity | null;
  prStatus?: PrDisplayStatus | null;
  restIcon?: ReactNode;
  /** The hover-revealed ⋯ menu (`SessionRowMenuButton`), pinned left of Archive. */
  menu?: ReactNode;
  archive?: ReactNode;
  fadeClassName?: string;
}) {
  const foldedDescription = useSidebarGroupActivityDescription(foldedChildrenActivity);
  const foldedFlags = sidebarGroupActivityToStatusFlags(foldedChildrenActivity);

  const effectiveWaiting = isWaitingPermission === true || foldedFlags.isWaitingPermission;
  const effectiveWorking = isWorking === true || foldedFlags.isWorking;
  const effectiveFailedTurn = hasFailedTurn === true || foldedFlags.hasFailedTurn;
  const effectiveUnread = hasUnreadMessages === true || foldedFlags.hasUnreadMessages;

  // The end slot outlives the status mark, so the hand-over hold lives here.
  const drawWorking = useWorkingHandOver(effectiveWorking, effectiveUnread, effectiveFailedTurn);
  const sendStatus = useAtomValue(sessionSendStatusAtomFamily(sessionId ?? ''));
  const prMergeStatus = useAtomValue(sessionPrMergeStatusAtomFamily(sessionId ?? ''));
  const shortcut = useSidebarRowShortcut(sessionId);
  const sendLabel = useSessionSendLabel(sendStatus);
  const prMergeLabel = useSessionPrMergeLabel(prMergeStatus);
  const effectiveSendState: SessionSendState | null =
    sendStatus?.state === 'failed' || foldedFlags.sendState === 'failed'
      ? 'failed'
      : (sendStatus?.state ?? foldedFlags.sendState);
  const activePrMergePhase =
    prMergeStatus?.phase === 'merging' || prMergeStatus?.phase === 'failed'
      ? prMergeStatus.phase
      : null;
  // Only attribute the indicator's hover/aria label to folded children when their
  // winning priority matches or outranks the parent's own mark.
  const ownPriority = sessionRowStatusPriority({
    isWaitingPermission,
    isWorking,
    hasFailedTurn,
    hasUnreadMessages,
    sendState: sendStatus?.state ?? null,
  });
  const foldedPriority = sessionRowStatusPriority(foldedFlags);
  const statusLabel =
    foldedDescription && foldedPriority > 0 && foldedPriority >= ownPriority
      ? foldedDescription
      : undefined;
  const showStatus =
    !shortcut &&
    hasSessionRowStatus({
      isWaitingPermission: effectiveWaiting,
      needsAttention,
      isWorking: drawWorking,
      hasFailedTurn: effectiveFailedTurn,
      hasUnreadMessages: effectiveUnread,
      sendState: effectiveSendState,
      prMergePhase: activePrMergePhase,
    });
  // Woken and idle are quiet resting marks: any status mark replaces them, and
  // they sit beside (never instead of) resting metrics. Woken outranks idle.
  const woken = useSidebarRowWoken(sessionId);
  const idle = useSidebarRowIdle(sessionId);
  const restWithIdle =
    woken && restIcon ? (
      <span {...stylex.props(rowParts.idleMark)}>
        <SessionRowWokenMark />
        {restIcon}
      </span>
    ) : woken ? (
      <SessionRowWokenMark atEnd />
    ) : idle && restIcon ? (
      <span {...stylex.props(rowParts.idleMark)}>
        <SessionRowIdleMark />
        {restIcon}
      </span>
    ) : idle ? (
      <SessionRowIdleMark atEnd />
    ) : (
      restIcon
    );
  const restContent = shortcut ? (
    <SidebarShortcutPill index={shortcut.index} platform={shortcut.platform} selected={selected} />
  ) : showStatus ? (
    <SessionRowStatusIndicator
      isWaitingPermission={effectiveWaiting}
      needsAttention={needsAttention}
      isWorking={drawWorking}
      hasFailedTurn={effectiveFailedTurn}
      hasUnreadMessages={effectiveUnread}
      sendState={effectiveSendState}
      sendProgress={
        sendStatus?.state === 'sending' && sendStatus.totalBytes > 0
          ? sendStatus.progress
          : undefined
      }
      sendLabel={sendLabel}
      prMergePhase={activePrMergePhase}
      prMergeLabel={prMergeLabel}
      statusLabel={statusLabel}
    />
  ) : prMergeStatus?.phase === 'merged' ? (
    <SessionPrIcon compact prStatus="merged" />
  ) : prMergeStatus?.phase === 'queued' &&
    prStatus !== 'merged' &&
    prStatus !== 'closed' &&
    prStatus !== 'queued' ? (
    <SessionPrIcon compact prStatus="queued" />
  ) : (
    restWithIdle
  );
  const hasRest = Boolean(restContent);
  const showActions = !shortcut && (Boolean(menu) || Boolean(archive));
  // Reserve the action hit target whenever something can occupy it; otherwise the
  // slot sizes to its resting content (for example, a PR icon). Each revealed
  // action owns one 20px column: ⋯ parks left of Archive, so a pair needs two —
  // one column would leave the ⋯ absolutely positioned over the title's tail.
  const actionColumns = showActions ? (menu ? 1 : 0) + (archive ? 1 : 0) : 0;
  const reserve = hasRest || showActions;
  const endSlotStyle = stylex.props(
    rowParts.endSlot,
    reserve
      ? actionColumns > 1
        ? rowParts.endReserveMultiple
        : rowParts.endReserve
      : rowParts.emptySlot
  );
  return (
    // pointer-events-none so the resting PR icon area still passes clicks through to
    // the row's navigation; the hover action buttons re-enable pointer events on hover.
    // justify-end keeps a narrower resting mark's right edge exactly where the
    // revealed action lands, so the row's rightmost mark never shifts on hover.
    <div data-session-row-end-slot="" {...endSlotStyle}>
      {hasRest ? (
        // Status marks and the compact ⌘ pill share the actions' 20px centre
        // column. Let the wider Control pill size the slot so the title
        // truncates before it and the digit stays inside the row.
        <span
          className={cn(
            stylex.props(
              rowParts.rest,
              (showStatus || shortcut?.platform === 'mac') && rowParts.restStatus,
              showActions && rowParts.restFade
            ).className,
            showActions && fadeClassName
          )}
        >
          {restContent}
        </span>
      ) : null}
      {!shortcut && menu ? (
        // The ⋯ shares Archive's 20px column when Archive is absent, and parks one
        // column to its left when both reveal — the pair stays flush at the right edge.
        <span
          data-session-row-menu=""
          {...stylex.props(
            rowParts.menuSlot,
            archive ? rowParts.menuBeforeArchive : rowParts.menuAtEnd
          )}
        >
          {menu}
        </span>
      ) : null}
      {!shortcut ? archive : null}
    </div>
  );
}

type SessionRowStatusFlags = SidebarRowRelationFields & {
  isWaitingPermission?: boolean;
  isWorking?: boolean;
  hasFailedTurn?: boolean;
  hasUnreadMessages?: boolean;
  sendState?: SessionSendState | null;
};

/**
 * What a folded group or folded opener hides, counted by the mark each hidden
 * row would draw: a row counts once, under its own priority
 * (`failed > waiting > working > sending > failedTurn > unread`), so the
 * numbers add up to the rows that are asking for attention.
 */
export type SidebarGroupActivity = {
  failed: number;
  waiting: number;
  working: number;
  sending: number;
  failedTurn: number;
  unread: number;
};

export const EMPTY_SIDEBAR_GROUP_ACTIVITY: SidebarGroupActivity = Object.freeze({
  failed: 0,
  waiting: 0,
  working: 0,
  sending: 0,
  failedTurn: 0,
  unread: 0,
});

export type ResolvedSessionRowStatusFlags = {
  isWaitingPermission: boolean;
  isWorking: boolean;
  hasFailedTurn: boolean;
  hasUnreadMessages: boolean;
  sendState: SessionSendState | null;
};

/** Single authoritative conversion from aggregated counts to row status flags. */
export function sidebarGroupActivityToStatusFlags(
  activity: SidebarGroupActivity | null | undefined
): ResolvedSessionRowStatusFlags {
  return {
    isWaitingPermission: (activity?.waiting ?? 0) > 0,
    isWorking: (activity?.working ?? 0) > 0,
    hasFailedTurn: (activity?.failedTurn ?? 0) > 0,
    hasUnreadMessages: (activity?.unread ?? 0) > 0,
    sendState: activity?.failed ? 'failed' : activity?.sending ? 'sending' : null,
  };
}

function sessionRowStatusPriority(flags: SessionRowStatusFlags): number {
  if (flags.sendState === 'failed') return 6;
  if (flags.isWaitingPermission) return 5;
  if (flags.isWorking) return 4;
  if (flags.sendState === 'sending') return 3;
  if (flags.hasFailedTurn) return 2;
  if (flags.hasUnreadMessages) return 1;
  return 0;
}

export function mergeSidebarGroupActivities(
  ...activities: ReadonlyArray<SidebarGroupActivity | null | undefined>
): SidebarGroupActivity {
  let failed = 0;
  let waiting = 0;
  let working = 0;
  let sending = 0;
  let failedTurn = 0;
  let unread = 0;
  for (const activity of activities) {
    if (!activity) continue;
    failed += activity.failed;
    waiting += activity.waiting;
    working += activity.working;
    sending += activity.sending;
    failedTurn += activity.failedTurn;
    unread += activity.unread;
  }
  if (!failed && !waiting && !working && !sending && !failedTurn && !unread) {
    return EMPTY_SIDEBAR_GROUP_ACTIVITY;
  }
  return { failed, waiting, working, sending, failedTurn, unread };
}

export function summarizeSidebarGroupActivity<Row extends SessionRowStatusFlags>(
  rows: Iterable<Row>,
  sendStates?: Readonly<Record<string, SessionSendState>>,
  getSessionId?: (row: Row) => string
): SidebarGroupActivity {
  let failed = 0;
  let waiting = 0;
  let working = 0;
  let sending = 0;
  let failedTurn = 0;
  let unread = 0;
  for (const row of rows) {
    const sendState =
      sendStates && getSessionId ? (sendStates[getSessionId(row)] ?? row.sendState) : row.sendState;
    if (sendState === 'failed') failed += 1;
    else if (row.isWaitingPermission) waiting += 1;
    else if (row.isWorking) working += 1;
    else if (sendState === 'sending') sending += 1;
    else if (row.hasFailedTurn) failedTurn += 1;
    else if (sidebarRowHasUnreadMessages(row)) unread += 1;
  }
  if (!failed && !waiting && !working && !sending && !failedTurn && !unread) {
    return EMPTY_SIDEBAR_GROUP_ACTIVITY;
  }
  return { failed, waiting, working, sending, failedTurn, unread };
}

/**
 * Summarizes hidden children for every collapsed opener node in a tree into a
 * memoizable map (`openerId -> SidebarGroupActivity`) without allocating fresh
 * objects during per-row render (preserving `React.memo` on row components).
 */
export function buildFoldedChildrenActivityMap<
  Item,
  Row extends SessionRowStatusFlags = SessionRowStatusFlags,
>(
  nodes: ReadonlyArray<{ id: string; expanded: boolean; collapsedChildren?: readonly Item[] }>,
  toRow: (item: Item) => Row,
  sendStates?: Readonly<Record<string, SessionSendState>>,
  getSessionId?: (row: Row) => string
): Map<string, SidebarGroupActivity> {
  const result = new Map<string, SidebarGroupActivity>();
  for (const node of nodes) {
    if (node.expanded || !node.collapsedChildren?.length) continue;
    const summary = summarizeSidebarGroupActivity(
      node.collapsedChildren.map(toRow),
      sendStates,
      getSessionId
    );
    if (hasSidebarGroupActivity(summary)) {
      result.set(node.id, summary);
    }
  }
  return result;
}

export function hasSidebarGroupActivity(activity: SidebarGroupActivity | null | undefined) {
  return Boolean(
    activity &&
    (activity.failed ||
      activity.waiting ||
      activity.working ||
      activity.sending ||
      activity.failedTurn ||
      activity.unread)
  );
}

/** "1 not sent · 1 waiting for approval · 2 working · 1 sending · 1 failed · 3 unread", omitting zeros. */
export function useSidebarGroupActivityDescription(
  activity: SidebarGroupActivity | null | undefined
): string | null {
  const { t } = useTranslation();
  if (!activity || !hasSidebarGroupActivity(activity)) return null;
  const parts: string[] = [];
  if (activity.failed) {
    parts.push(t('sidebar.groupActivity.failed', { count: activity.failed }));
  }
  if (activity.waiting) {
    parts.push(
      t('sidebar.groupActivity.waiting', '{{count}} waiting for approval', {
        count: activity.waiting,
      })
    );
  }
  if (activity.working) {
    parts.push(
      t('sidebar.groupActivity.working', '{{count}} working', { count: activity.working })
    );
  }
  if (activity.sending) {
    parts.push(t('sidebar.groupActivity.sending', { count: activity.sending }));
  }
  if (activity.failedTurn) {
    parts.push(
      t('sidebar.groupActivity.failedTurn', '{{count}} failed', { count: activity.failedTurn })
    );
  }
  if (activity.unread) {
    parts.push(t('sidebar.groupActivity.unread', '{{count}} unread', { count: activity.unread }));
  }
  return parts.join(' · ');
}

/**
 * The status a FOLDED group (project, repo, machine, section) draws for the
 * Sessions it hides: the one 14px mark a row would draw, in the same trailing
 * column as the rows, chosen by the rows' own priority. Folding therefore never
 * hides that something is waiting on the user, running, failed, or finished unread —
 * and an expanded group draws nothing, because its rows already say it.
 *
 * One mark, never a count or a stack: the glance answers "does anything in
 * here need me?", the hover (`description`) answers "how much?", and expanding
 * answers "which?". The mark stays mounted across status changes and runs the
 * same working → unread hand-over as a row, so the group plays the done
 * transition when its last running Session finishes.
 *
 * Pass `describe={false}` when the header already owns a hover surface (the
 * project path tooltip) and put the description there: two hover surfaces on
 * one header open together.
 */
export function SidebarGroupActivityMark({
  activity,
  describe = true,
}: {
  activity: SidebarGroupActivity | null | undefined;
  describe?: boolean;
}) {
  const description = useSidebarGroupActivityDescription(activity);
  const { isWaitingPermission, isWorking, hasFailedTurn, hasUnreadMessages, sendState } =
    sidebarGroupActivityToStatusFlags(activity);
  const drawWorking = useWorkingHandOver(isWorking, hasUnreadMessages, hasFailedTurn);
  const hasStatus = hasSessionRowStatus({
    isWaitingPermission,
    isWorking: drawWorking,
    hasFailedTurn,
    hasUnreadMessages,
    sendState,
  });
  // Keep the slot mounted while empty so the hand-over state survives.
  const mark = (
    <span
      data-sidebar-group-activity=""
      role={hasStatus && description ? 'img' : undefined}
      aria-label={hasStatus && description ? description : undefined}
      {...stylex.props(
        rowParts.groupActivity,
        hasStatus ? rowParts.groupActivityWidth : rowParts.emptySlot
      )}
    >
      {hasStatus ? (
        <SessionRowStatusIndicator
          isWaitingPermission={isWaitingPermission}
          isWorking={drawWorking}
          hasFailedTurn={hasFailedTurn}
          hasUnreadMessages={hasUnreadMessages}
          sendState={sendState}
        />
      ) : null}
    </span>
  );
  if (!describe || !hasStatus || !description) return mark;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger delay={300} render={mark} />
      <Tooltip.Content side="right">{description}</Tooltip.Content>
    </Tooltip.Root>
  );
}

/**
 * Remote repository identity mark shared by sidebar group headers, Updated rows,
 * and `SessionInfoCard`. Renders the static GitLab mark for GitLab hosts (never
 * requesting a GitHub avatar for a GitLab namespace) and the cached GitHub owner
 * avatar with a `<Github />` fallback for GitHub hosts.
 *
 * `provider` is required so callers cannot silently omit host resolution.
 */
export function RemoteRepoIcon({
  repoFullName,
  provider,
  className,
  avatarClassName,
  style,
  crossOrigin,
  onImageLoad,
}: {
  repoFullName: string | null;
  provider: GitHostKind | null | undefined;
  className?: string;
  /** Optional styling applied only to the avatar `<img>` (not SVG glyphs). */
  avatarClassName?: string;
  style?: CSSProperties;
  crossOrigin?: 'anonymous' | 'use-credentials' | '';
  onImageLoad?: ReactEventHandler<HTMLImageElement>;
}) {
  const ownerHandle = repoFullName ? (repoFullName.split('/')[0] ?? '').trim() : '';
  const [failed, setFailed] = useState(false);

  if (provider === 'gitlab') {
    return <GitLabIcon className={className} style={style} aria-hidden="true" />;
  }
  if (!ownerHandle || failed) {
    return <Github className={className} style={style} aria-hidden="true" />;
  }
  return (
    <CachedAvatarImg
      src={getGitHubOwnerAvatarUrl(ownerHandle)}
      alt=""
      aria-hidden="true"
      className={cn(stylex.props(rowParts.ownerAvatar).className, avatarClassName ?? className)}
      style={style}
      crossOrigin={crossOrigin}
      onLoad={onImageLoad}
      onError={() => setFailed(true)}
    />
  );
}

// Shared section-header metrics. Every sidebar organize mode (Workspace local
// project / Repositories sections and the flat Updated list) uses these so
// section labels read identically (the footnote role, in the sidebar's muted
// ink — a step quieter than the session titles under them, but not a further
// fade: /55 and then /70 left "Pinned"/"Chats" and the filter icon nearly
// illegible on light sidebars).
/**
 * Top-level group label (a machine, Repositories, Chats). Projects and
 * repos sit flush below it, so the header is told apart by type alone: about
 * 12px medium at the default tier, muted, a 26px row with no hover fill, above
 * the 13px rows with a hover fill. Every group label uses exactly this class —
 * one size (from the interface font size, not the parent's `em`), one color — so
 * the groups read as one consistent layer. The color is its own step, the muted
 * ink at 80% (about #868686, 3.2:1 in Lody Light): at the full muted ink a label
 * matched the icons and details beside it and stopped reading as a heading over
 * the rows, while the earlier 70% (1.9:1) read as disabled.
 */
export const SIDEBAR_GROUP_LABEL_COLOR_CLASS = stylex.props(rowParts.groupLabelInk).className ?? '';
const sidebarTypography = stylex.create({
  group: { fontSize: text.footnoteSize, lineHeight: text.footnoteLeading },
  row: { fontSize: text.subheadlineSize, lineHeight: text.subheadlineLeading },
  groupLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
  },
  // The sidebar has two type sizes below the row: the footnote (12px) for group
  // labels and every trailing detail. A separate 11px caption step sat one pixel
  // under it, which read as noise rather than hierarchy.
  caption: { fontSize: text.footnoteSize, lineHeight: text.footnoteLeading },
  control: { fontSize: text.subheadlineSize, lineHeight: text.subheadlineLeading },
});
export const SIDEBAR_ROW_TEXT_CLASS = stylex.props(sidebarTypography.row).className;
export const SIDEBAR_CAPTION_TEXT_CLASS = stylex.props(sidebarTypography.caption).className;
export const SIDEBAR_HELPER_TEXT_CLASS = stylex.props(sidebarTypography.group).className;
export const SIDEBAR_CONTROL_TEXT_CLASS = stylex.props(sidebarTypography.control).className;
export const SIDEBAR_GROUP_LABEL_CLASS = cn(
  stylex.props(sidebarTypography.groupLabel).className,
  SIDEBAR_GROUP_LABEL_COLOR_CLASS
);

const sidebarStickySection = stylex.create({
  header: {
    position: 'sticky',
    top: 0,
    // Above row controls (z 20) that scroll beneath it.
    zIndex: 30,
    backgroundColor: themeColors.sidebar,
  },
  // Below the section header, so a subsection pushed out slides beneath it.
  subheader: {
    position: 'sticky',
    top: sidebar.sectionHeaderHeight,
    zIndex: 29,
    backgroundColor: themeColors.sidebar,
  },
});
/**
 * A top-level section header that sticks to the top of the sidebar viewport
 * while its rows scroll beneath it. Apply it to the header's element that is a
 * direct child of the section's own container: sticky positioning is bounded by
 * that parent, so the next section's header pushes this one out as it arrives.
 * The pinned box must be exactly the header's height (spacing goes in margins),
 * because subsection headers pin directly below it.
 */
export const SIDEBAR_STICKY_SECTION_HEADER_CLASS =
  stylex.props(sidebarStickySection.header).className ?? '';
/**
 * A second-level header (a machine's project folder, a GitHub repository or
 * project group) that pins directly below its section's header, under the same
 * direct-child rule as {@link SIDEBAR_STICKY_SECTION_HEADER_CLASS}.
 */
export const SIDEBAR_STICKY_SUBSECTION_HEADER_CLASS =
  stylex.props(sidebarStickySection.subheader).className ?? '';

/**
 * One branch segment of a row meta line: the GitBranch mark and the
 * truncating branch name. Shared by Workspace rows (`SidebarSessionMetaLine`)
 * and Updated rows, which compose their available detail segments into the
 * same second line.
 */
export function SidebarBranchSegment({ branchName }: { branchName?: string | null }) {
  const branch = typeof branchName === 'string' ? branchName.trim() : '';
  if (!branch) return null;
  return (
    <span {...stylex.props(rowParts.branchRow)}>
      <GitBranch {...stylex.props(rowParts.smallGlyph)} strokeWidth={1.75} aria-hidden="true" />
      <span {...stylex.props(rowParts.clipped)}>{branch}</span>
    </span>
  );
}

/**
 * The second line of a two-line session row: the branch, then the relative time.
 * The branch is the one that gives way (it truncates), the time never does.
 * Chats have no branch and stay one line, so they never render this. Rows that carry it use
 * `sidebarSurface.tall`; the 4px gap and one footnote line are what
 * `session-row-leading-slot.tsx` adds to the first child's trunk, so keep them
 * in step. The label ticks here, in the leaf, not in the memoized row around it.
 */
export function SidebarSessionMetaLine({
  branchName,
  latestMessageAt,
}: {
  branchName?: string | null;
  latestMessageAt: RelativeTimeValue;
}) {
  const now = useStableNow();
  const relativeTime = formatCompactRelativeTime(latestMessageAt, now);
  return (
    <div
      data-sidebar-session-meta=""
      className={cn(
        stylex.props(rowParts.metaLine).className,
        SIDEBAR_CAPTION_TEXT_CLASS,
        stylex.props(sidebarSurface.meta).className
      )}
    >
      <SidebarBranchSegment branchName={branchName} />
      <span {...stylex.props(rowParts.tabular)}>{relativeTime}</span>
    </div>
  );
}

/**
 * The ONE section header shared by every sidebar organize mode, so section labels
 * stay visually consistent across Workspace and Updated modes. An optional leading
 * `icon` is a real flex child (vertically centered by the row), NOT nested inside
 * the truncating label span — that keeps an icon+label header (e.g. a machine name
 * with a Monitor glyph) aligned with a plain-text one.
 */
export function SidebarSectionHeader({
  icon,
  label,
  collapsed,
  menu,
  action,
  activity,
  onToggleCollapsed,
  isMobile,
  toggleLabel,
}: {
  icon?: ReactNode;
  label: ReactNode;
  collapsed?: boolean;
  menu?: ReactNode;
  action?: ReactNode;
  /**
   * Status of the Sessions this section hides. Drawn only while collapsed, as
   * {@link SidebarGroupActivityMark}; an expanded section's rows speak for it.
   */
  activity?: SidebarGroupActivity | null;
  onToggleCollapsed?: () => void;
  isMobile?: boolean;
  toggleLabel?: string;
}) {
  const canToggle = typeof onToggleCollapsed === 'function';
  const handleToggle = () => {
    if (canToggle) onToggleCollapsed?.();
  };
  const activityMark =
    collapsed && activity ? <SidebarGroupActivityMark activity={activity} /> : null;
  const trailingActivityMark = menu && activityMark ? activityMark : null;
  const toggleActivityMark = !menu && activityMark ? activityMark : null;
  const toggle = (
    <div
      role={canToggle ? 'button' : undefined}
      tabIndex={canToggle ? 0 : -1}
      aria-expanded={canToggle ? !collapsed : undefined}
      aria-label={canToggle ? toggleLabel : undefined}
      onClick={canToggle ? handleToggle : undefined}
      onKeyDown={
        canToggle
          ? (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              handleToggle();
            }
          : undefined
      }
      className={cn(
        stylex.props(rowParts.sectionButton, canToggle ? rowParts.clickable : rowParts.inert)
          .className,
        SIDEBAR_GROUP_LABEL_CLASS,
        canToggle && !isMobile && stylex.props(rowParts.sectionHover).className
      )}
    >
      {icon}
      <span {...stylex.props(rowParts.clipped)}>{label}</span>
      {canToggle ? (
        <ChevronDown
          className={cn(
            stylex.props(
              rowParts.sectionChevron,
              (collapsed || isMobile) && rowParts.visibleChevron,
              collapsed ? rowParts.collapsed : rowParts.expanded
            ).className,
            // This shared header is reserved for top-level sections (Chats,
            // machine names, Repositories), whose folded affordance stays visible.
            !collapsed && !isMobile && stylex.props(rowParts.chevronReveal).className
          )}
          aria-hidden="true"
        />
      ) : null}
      <span {...stylex.props(rowParts.spacer)} aria-hidden="true" />
      {toggleActivityMark}
    </div>
  );
  return (
    <div
      data-sidebar-section-header=""
      {...withClassName(
        stylex.props(rowParts.treeRow, rowParts.treeFocus, sidebarSectionHeaderMarker),
        'group'
      )}
    >
      {toggle}
      {menu || action ? (
        <SidebarSectionHeaderEnd
          menu={menu}
          action={action}
          activityMark={trailingActivityMark}
          onToggle={canToggle ? handleToggle : undefined}
          isMobile={isMobile}
        />
      ) : null}
    </div>
  );
}

/** A folded section's status gives its slot to the menu on hover or keyboard focus. */
export function SidebarSectionHeaderEnd({
  menu,
  action,
  activityMark,
  onToggle,
  isMobile,
}: {
  menu?: ReactNode;
  action?: ReactNode;
  activityMark?: ReactNode;
  onToggle?: () => void;
  isMobile?: boolean;
}) {
  const overlayMenuOnHover = Boolean(menu) && !isMobile;
  const mark = activityMark ? (
    <span
      onClick={onToggle}
      {...stylex.props(
        rowParts.sectionActivity,
        Boolean(onToggle) && rowParts.clickable,
        overlayMenuOnHover && rowParts.sectionActivityHide
      )}
    >
      {activityMark}
    </span>
  ) : null;
  return (
    <div
      {...stylex.props(
        rowParts.sectionEnd,
        Boolean(action) && rowParts.sectionEndAction,
        !action && (overlayMenuOnHover || mark) && rowParts.sectionEndMark
      )}
    >
      {overlayMenuOnHover ? (
        <span
          data-sidebar-section-menu=""
          {...stylex.props(
            rowParts.sectionMenu,
            Boolean(action) && rowParts.sectionMenuWide,
            sidebarSectionMenuMarker
          )}
        >
          {mark}
          <span {...stylex.props(rowParts.sectionMenuOverlay)}>{menu}</span>
        </span>
      ) : (
        <>
          {menu}
          {mark}
        </>
      )}
      {action}
    </div>
  );
}

const SIDEBAR_SKELETON_ROW_WIDTHS = ['68%', '56%', '74%', '62%', '70%'] as const;

/**
 * Loading state for the sidebar lists. Keep this anatomy in sync with the
 * real section header and single-line rows: the skeleton is intentionally not
 * a card, because the loaded rows are flat and use the section's own spacing.
 */
export function SidebarListSkeleton({
  className,
  xstyle,
  showHeaderIcon = true,
  sectionClassName = stylex.props(rowParts.listSpacing).className,
}: {
  className?: string;
  xstyle?: stylex.StyleXStyles;
  showHeaderIcon?: boolean;
  sectionClassName?: string;
}) {
  const { t } = useTranslation();
  return (
    <div
      className={cn(stylex.props(rowParts.listStack, xstyle).className, className)}
      style={stylex.props(rowParts.listStack, xstyle).style}
      data-sidebar-loading-skeleton=""
    >
      <span role="status" {...stylex.props(rowParts.loadingStatus)}>
        {t('common.loading', 'Loading…')}
      </span>
      <div className={cn(stylex.props(rowParts.skeletonSection).className, sectionClassName)}>
        <div className={cn('group', stylex.props(rowParts.skeletonHeaderRow).className)}>
          <div {...stylex.props(rowParts.skeletonHeader)}>
            {showHeaderIcon ? (
              <span {...stylex.props(rowParts.skeletonIconBox)}>
                <Skeleton {...stylex.props(rowParts.skeletonIcon)} />
              </span>
            ) : null}
            <Skeleton {...stylex.props(rowParts.skeletonTitle)} />
          </div>
        </div>
        <div {...stylex.props(rowParts.skeletonRows)}>
          {SIDEBAR_SKELETON_ROW_WIDTHS.map((width, index) => (
            <div key={index} {...stylex.props(rowParts.skeletonRow)}>
              <Skeleton {...stylex.props(rowParts.skeletonAvatar)} />
              <Skeleton className={stylex.props(rowParts.skeletonLine).className} width={width} />
              <Skeleton {...stylex.props(rowParts.skeletonTail)} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * Tail disclosure row ("Show more" / "Show less") shared by desktop sidebar
 * session lists so it keeps the exact height (`8px + text.subheadlineLeading`)
 * and title column alignment of a one-line session row across font-size tiers.
 */
export function SidebarShowMoreButton({
  label,
  isMobile = false,
  onClick,
  ...props
}: Omit<
  ComponentPropsWithoutRef<'button'>,
  'type' | 'children' | 'className' | 'aria-label' | 'onClick'
> & {
  [key: `data-${string}`]: string | undefined;
  label: string;
  isMobile?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      {...props}
      type="button"
      aria-label={label}
      onClick={onClick}
      className={cn(
        SIDEBAR_CAPTION_TEXT_CLASS,
        stylex.props(
          sidebarSurface.row,
          sidebarSurface.snug,
          rowParts.showMoreButton,
          isMobile ? rowParts.showMoreGapMobile : rowParts.showMoreGapDesktop
        ).className
      )}
    >
      <span
        className={cn(stylex.props(rowParts.showMoreSpacer).className, SIDEBAR_ROW_LINE_CLASS)}
        aria-hidden="true"
      />
      <span {...stylex.props(rowParts.showMoreLabel)}>{label}</span>
    </button>
  );
}
