'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  Copy,
  ExternalLink,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestClosed,
  Github,
  Layers2,
  MinusCircle,
  RefreshCcw,
  Settings,
  ShieldAlert,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Spinner } from '@/ui/spinner';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_GITLAB_BASE_URL,
  formatPullRequestUrl,
  type GitHostEnvironmentDeployment,
  type GitHostKind,
  type GitHubCheckRun,
  type GitHubCheckRunsSummary,
  type GitHubIssueComment,
  type GitHubMergeMethod,
  type GitHubMergeQueueEntryState,
  type GitHubPullRequestDetails,
  type GitHubReview,
  type GitHubReviewThread,
} from '@lody/shared';
import {
  getGitHostPresentation,
  resolveGitHostPresentationFromUrl,
} from '@/lib/git-host-presentation';

import { withClassName } from '@/lib/stylex';
import { cn } from '@lody/views/lib/cn';
import {
  WINDOW_DRAG_EXEMPT_CLASS,
  useMacTrafficLightRowPadStyle,
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';
import { CachedAvatarImage } from '@/components/cached-avatar-img';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import {
  derivePrDisplayStatusFromDetails,
  resolveMergeKind,
  type MergeKind,
} from '@/lib/github-pr-details-state';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space } from '@lody/ui/tokens/scales.stylex';
import { Avatar, type AvatarSize } from '@lody/ui/avatar';
import { Button, ButtonGroup } from '@lody/ui/button';
import { Tabs } from '@lody/ui/tabs';
import { ScrollArea } from '@lody/ui/scroll-area';
import { Skeleton } from '@lody/ui/skeleton';
import { Textarea } from '@lody/ui/textarea';
import { SessionCommentMarkdown } from '@/ui/diff-viewer/session-comment-markdown';
import {
  GitHubCommentThread,
  formatGitHubRelativeTime,
} from '@/ui/diff-viewer/github-comment-thread';
import {
  PullRequestBadge,
  type PullRequestBadgeMeta,
} from '@/components/sessions/pull-request-badge';
import { Menu } from '@/ui/menu';
import { PR_MERGE_METHODS } from './pr-merge-button';
import { PrChangesView } from './pr-changes-view';
import type { UseGitHubPrDiffResult } from '@/hooks/use-github-pr-diff';
import {
  resolvePrLineStats,
  sumPrFileStats,
  type PrCommitSelection,
  type PrLineStats,
} from '@/lib/github-pr-diff';
import { useWindowClipboard } from '@/lib/popup-window-context';
import { usePrLinkInterceptor } from '@/components/ai-gui/pr-link-context';

/** The tab's own width, not the window's: the PR tab lives in a resizable side panel. */
const NARROW = '@container pr-tab (width < 420px)';
const TINY = '@container pr-tab (width < 280px)';
const MONO = 'var(--font-mono)';
/** One column, centred, however wide the panel is dragged. */
const COLUMN = '48rem';
/** Where an activity row's text starts: its padding, the 20px avatar and the gap. */
const ENTRY_GUTTER = 'calc(12px + 20px + 8px)';
/** Descriptions taller than this fold behind "Show more". */
const DESCRIPTION_FOLD = '22rem';
const FOCUS_RING = `0 0 0 ${focus.ringWidth} ${colors.accent}`;
/**
 * The ground the tab's cards stand on: a step below the panel, as settings'
 * canvas is. In light the panel and a card are both white, so a card on the
 * bare panel read only by its hairline; mixed toward black from the panel's own
 * fill, the step holds in both palettes and the cards sit one rung above it.
 */
const CANVAS = `color-mix(in oklab, ${colors.background}, black 3.5%)`;
/** How far a scrolled block fades as it passes under the comment composer. */
const SCROLL_FADE = '16px';
/**
 * The comment's submit sits inside the well's bottom-right corner, 4px in — the
 * inset `Input` gives whatever it holds — and the text keeps clear of it.
 */
const COMPOSER_ACTION_INSET = '4px';
/** Room under the text for the submit: a mini Button (24px) and its inset twice. */
const COMPOSER_ACTION_ROOM = `calc(${COMPOSER_ACTION_INSET} * 2 + 24px)`;

const styles = stylex.create({
  root: {
    containerType: 'inline-size',
    containerName: 'pr-tab',
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    backgroundColor: CANVAS,
    color: colors.label,
  },
  /**
   * Every block — breadcrumb, title, description, cards, composer — sits in this
   * one column, so the tab has one left edge and one right edge. The gutter
   * outside it is the band's own padding, never the column's.
   */
  column: { boxSizing: 'border-box', width: '100%', maxWidth: COLUMN, marginInline: 'auto' },
  gutter: { paddingInline: space[4] },
  gutterEmbedded: { paddingInline: '20px' },
  headerGutterPhysical: { paddingLeft: space[4], paddingRight: space[4] },
  headerBesideTrafficLights: { paddingLeft: '100px' },
  dragExemptWrap: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 },

  // The header and the branch row are the page, not a band: no rule under either.
  header: {
    boxSizing: 'border-box',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    height: 'calc(3.75rem + var(--safe-area-top))',
    paddingTop: 'var(--safe-area-top)',
  },
  headerRow: { display: 'flex', minWidth: 0, alignItems: 'center', gap: space[2] },
  /** Where this PR lives, as a path: the repository, then the number. */
  crumbs: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'baseline',
    gap: space[1],
    fontSize: '0.9em',
    fontVariantNumeric: 'tabular-nums',
  },
  repoName: {
    display: { default: 'block', [TINY]: 'none' },
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.secondaryLabel,
  },
  crumbSeparator: { display: { default: 'inline', [TINY]: 'none' }, color: colors.tertiaryLabel },
  crumbNumber: { flexShrink: 0, fontWeight: 500, color: colors.label },
  headerActions: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
    marginInlineStart: 'auto',
  },
  tabRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  tabRowActions: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    marginInlineStart: 'auto',
  },
  embeddedBar: {
    boxSizing: 'border-box',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    height: '3rem',
    paddingInline: '20px',
  },
  embeddedLead: { display: 'flex', minWidth: 0, alignItems: 'center', gap: space[2] },
  embeddedRepo: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.9em',
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  shrink: { flexShrink: 0 },

  /** The PR's state, then where it goes: `main ← feat/x`. */
  stateLine: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    rowGap: space[1.5],
    columnGap: space[2],
    minWidth: 0,
  },
  stackCard: { marginBlock: space[3], fontSize: '0.875rem' },
  stackHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    padding: '12px 14px 8px',
    color: colors.secondaryLabel,
  },
  stackHeaderTitle: { color: colors.label, fontWeight: 600 },
  stackPosition: { marginInlineStart: 'auto', fontVariantNumeric: 'tabular-nums' },
  stackList: { listStyle: 'none', margin: 0, padding: '0 8px 4px' },
  stackRow: { margin: 0, padding: 0 },
  stackLink: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    padding: '8px 6px',
    borderRadius: radius.medium,
    color: colors.label,
    textDecoration: 'none',
    ':hover': { backgroundColor: 'color-mix(in oklab, transparent, currentColor 5%)' },
    ':focus-visible': { outline: `2px solid ${colors.accent}`, outlineOffset: '-2px' },
  },
  stackCurrent: {
    backgroundColor: 'color-mix(in oklab, transparent, currentColor 6%)',
    fontWeight: 600,
  },
  stackIcon: { flexShrink: 0, width: 16, height: 16, marginTop: '2px' },
  stackOpen: { color: 'hsl(var(--github-open))' },
  stackMerged: { color: 'hsl(var(--github-merged))' },
  stackClosed: { color: 'hsl(var(--github-closed))' },
  stackDraft: { color: 'hsl(var(--github-draft))' },
  stackTitle: { minWidth: 0, overflowWrap: 'anywhere', lineHeight: 1.4 },
  stackNumber: { color: colors.secondaryLabel, fontWeight: 400, marginInlineStart: space[1] },
  stackFooter: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    boxShadow: `inset 0 1px 0 ${colors.separator}`,
    padding: '10px 14px',
    color: colors.secondaryLabel,
    fontSize: '0.9em',
  },
  stackMeta: { padding: '0 14px 10px', color: colors.secondaryLabel },
  statePill: {
    boxSizing: 'border-box',
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
    height: '22px',
    paddingInline: '8px 9px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    fontSize: '0.8em',
    fontWeight: 500,
    lineHeight: 1,
    whiteSpace: 'nowrap',
  },
  stateOpen: {
    backgroundColor: 'hsl(var(--github-open) / 0.14)',
    color: 'hsl(var(--github-open))',
  },
  stateMerged: {
    backgroundColor: 'hsl(var(--github-merged) / 0.16)',
    color: 'hsl(var(--github-merged))',
  },
  stateClosed: {
    backgroundColor: 'hsl(var(--github-closed) / 0.14)',
    color: 'hsl(var(--github-closed))',
  },
  stateDraft: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 8%)`,
    color: colors.secondaryLabel,
  },
  stateQueued: {
    backgroundColor: 'hsl(var(--github-queued) / 0.16)',
    color: 'hsl(var(--github-queued))',
  },
  refs: {
    display: 'flex',
    minWidth: 0,
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1],
  },
  refArrow: { flexShrink: 0, width: '12px', height: '12px', color: colors.tertiaryLabel },
  branchChip: {
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    margin: 0,
    borderWidth: 0,
    paddingInline: space[1.5],
    paddingBlock: '2px',
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    backgroundColor: {
      default: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 10%)`,
    },
    fontFamily: MONO,
    fontSize: '0.8em',
    fontWeight: 400,
    color: colors.label,
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': FOCUS_RING },
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  /** The base is where it lands, so it reads quieter than the branch it takes. */
  branchChipBase: { color: colors.secondaryLabel },

  scroll: { flexGrow: 1, flexBasis: 0, minHeight: 0 },
  /** Content passes under the composer through a short fade, not a hard cut. */
  scrollUnderComposer: {
    maskImage: `linear-gradient(to bottom, black calc(100% - ${SCROLL_FADE}), transparent)`,
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: '20px',
    // The header bar's own lower half is already the space above the title.
    paddingTop: space[1],
    paddingBottom: 'calc(1.25rem + var(--safe-area-bottom))',
  },
  bodyEmbedded: { gap: '14px', paddingTop: '20px', paddingBottom: '20px' },
  skeleton: { display: 'flex', flexDirection: 'column', gap: space[3] },

  // A document, not a band of chips: the title leads, one line says what state
  // the PR is in and where it goes, one line says who and how much.
  titleSection: { display: 'flex', flexDirection: 'column', gap: space[3] },
  titleSectionEmbedded: { gap: space[2] },
  title: {
    margin: 0,
    fontSize: '1.4em',
    fontWeight: 600,
    lineHeight: 1.3,
    letterSpacing: '-0.012em',
    textWrap: 'pretty',
  },
  titleEmbedded: { fontSize: '1.1em' },
  meta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    rowGap: space[1],
    columnGap: space[1.5],
    fontSize: '0.8em',
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  metaDot: { color: colors.tertiaryLabel },
  author: { color: colors.label, fontWeight: 500 },
  additions: { color: colors.success },
  deletions: { color: colors.destructive },
  description: {
    position: 'relative',
    marginTop: space[1],
    fontSize: '1em',
    lineHeight: 1.625,
    color: colors.label,
  },
  /**
   * A long PR template would push checks and reviews — what the panel is
   * opened for — below the fold, so a tall description is clipped until asked.
   */
  descriptionFolded: {
    maxHeight: DESCRIPTION_FOLD,
    overflow: 'hidden',
    maskImage: 'linear-gradient(to bottom, black calc(100% - 4.5rem), transparent)',
  },
  descriptionToggle: { display: 'flex', marginTop: `calc(-1 * ${space[1]})` },
  descriptionEmbedded: { fontSize: '0.9em' },
  noDescription: {
    margin: 0,
    fontSize: '0.8em',
    fontStyle: 'italic',
    color: colors.secondaryLabel,
  },

  // A message is a tint and a mark, never a bordered box.
  notice: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontSize: '0.9em',
    color: colors.label,
  },
  noticeDanger: { backgroundColor: `color-mix(in oklab, transparent, ${colors.destructive} 10%)` },
  noticeWarning: { backgroundColor: `color-mix(in oklab, transparent, ${colors.warning} 10%)` },
  noticeBody: { flexGrow: 1, minWidth: 0, margin: 0 },
  noticeTitle: { margin: 0, fontWeight: 500 },
  noticeTitleDanger: { color: colors.destructive },
  noticeText: { margin: 0, marginTop: '2px', color: colors.secondaryLabel },
  noticeDetail: { margin: 0, marginTop: '2px', fontSize: '0.8em', color: colors.secondaryLabel },
  /** The degraded panel's actions sit on their own row under the text. */
  noticeActionRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    marginTop: space[3],
  },
  unavailableStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  recoveryCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingInline: space[3],
    paddingBlock: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: `inset 0 0 0 1px ${colors.separator}`,
    fontSize: '0.875em',
  },
  recoveryTitle: {
    margin: 0,
    fontSize: '0.9em',
    fontWeight: 600,
    color: colors.label,
  },
  recoveryList: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    margin: 0,
    padding: 0,
    listStyle: 'none',
  },
  recoveryItem: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingTop: space[3],
    boxShadow: `inset 0 1px 0 ${colors.separator}`,
  },
  recoveryItemFirst: {
    paddingTop: 0,
    boxShadow: 'none',
  },
  recoveryItemHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontWeight: 500,
    color: colors.label,
  },
  recoveryItemIcon: {
    flexShrink: 0,
    width: '14px',
    height: '14px',
    color: colors.secondaryLabel,
  },
  recoveryItemDesc: {
    margin: 0,
    fontSize: '0.9em',
    lineHeight: 1.45,
    color: colors.secondaryLabel,
  },
  recoveryItemActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    marginTop: space[1],
  },
  recoveryCodeButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    margin: 0,
    paddingInline: space[2],
    paddingBlock: space[1],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    borderWidth: 0,
    backgroundColor: {
      default: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 10%)`,
    },
    boxShadow: `inset 0 0 0 1px ${colors.separator}`,
    color: colors.label,
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '0.85em',
    lineHeight: 1.3,
    cursor: 'pointer',
    ':focus-visible': { outline: `2px solid ${colors.accent}`, outlineOffset: '2px' },
  },
  recoveryCopiedHint: {
    fontFamily: 'inherit',
    fontSize: '0.85em',
    color: colors.secondaryLabel,
  },
  /** A link inside a sentence: accent, underlined under the pointer. */
  textLink: {
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    boxShadow: 'none',
    color: colors.accent,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    lineHeight: 'inherit',
    fontWeight: 500,
    textDecorationLine: { default: 'none', ':hover': 'underline' },
    textUnderlineOffset: '3px',
    cursor: 'pointer',
  },

  mark: { flexShrink: 0, width: '16px', height: '16px', marginTop: '2px' },
  markCentered: { marginTop: 0 },

  glyph12: { flexShrink: 0, width: '12px', height: '12px' },
  glyph14: { flexShrink: 0, width: '14px', height: '14px' },
  glyph16: { flexShrink: 0, width: '16px', height: '16px' },
  /** A glyph inside an icon-only Button fills the box the button draws. */
  fill: { width: '100%', height: '100%' },
  success: { color: colors.success },
  warning: { color: colors.warning },
  danger: { color: colors.destructive },
  muted: { color: colors.secondaryLabel },

  // The card rung: a lift and no edge.
  card: {
    overflow: 'hidden',
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    borderRadius: radius.large,
    cornerShape: corner.shape,
  },
  list: { margin: 0, padding: 0, listStyle: 'none' },
  /** Every row of a card but the first is ruled from the one above. */
  ruled: { boxShadow: `inset 0 1px 0 ${colors.separator}` },

  checksToggle: {
    boxSizing: 'border-box',
    display: 'flex',
    flexGrow: 1,
    minWidth: 0,
    alignItems: 'center',
    gap: space[2],
    margin: 0,
    borderWidth: 0,
    paddingInline: space[3],
    paddingBlock: '10px',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    color: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.label} 4%)`,
    },
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': `inset ${FOCUS_RING}` },
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  /** A card without check runs has nothing to expand: same row, no pointer. */
  checksStatic: { cursor: 'default', backgroundColor: 'transparent' },
  mergeRow: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  verdict: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    minWidth: 0,
  },
  verdictTitle: { fontSize: '0.9em', fontWeight: 500, lineHeight: 1.35 },
  verdictDetail: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    fontSize: '0.8em',
    lineHeight: 1.35,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  merged: { color: 'hsl(var(--github-merged))' },
  /**
   * The box a card row's leading mark sits in. The verdict's 16px mark and a
   * run's 14px one share it, so every row's text starts at one inset.
   */
  markSlot: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '16px',
    height: '16px',
  },
  chevron: {
    transitionProperty: 'transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  chevronOpen: { transform: 'rotate(180deg)' },
  truncate: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  grow: { flexGrow: 1 },
  runRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[1.5],
    fontSize: '0.9em',
  },
  checksGroupHeader: {
    paddingInline: space[3],
    paddingBlock: '5px',
    fontSize: '0.75em',
    fontWeight: 500,
    letterSpacing: '0.01em',
    color: colors.secondaryLabel,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 2.5%)`,
    boxShadow: `inset 0 1px 0 ${colors.separator}`,
  },
  runApp: { flexShrink: 0, fontSize: '0.8em', color: colors.secondaryLabel },
  iconLink: {
    display: 'inline-flex',
    flexShrink: 0,
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    color: { default: colors.tertiaryLabel, ':hover': colors.label },
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': FOCUS_RING },
    transitionProperty: 'color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  pushEnd: { marginInlineStart: 'auto' },

  // One conversation, one card: each comment, review or thread is a ruled row.
  // A row reads as a sentence — who, did what, when — and what they wrote sits
  // under their name, not under their avatar.
  entry: { display: 'flex', flexDirection: 'column', minWidth: 0 },
  entryHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    paddingInline: space[3],
    paddingTop: space[3],
    paddingBottom: space[1.5],
  },
  entrySentence: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: space[1.5],
    rowGap: '2px',
    minWidth: 0,
  },
  entryAuthor: { fontSize: '0.9em', fontWeight: 500 },
  entryVerb: {
    display: 'inline-flex',
    alignItems: 'center',
    alignSelf: 'center',
    gap: space[1],
    fontSize: '0.8em',
    color: colors.secondaryLabel,
  },
  entryMeta: { fontSize: '0.8em', color: colors.tertiaryLabel },
  entryBody: {
    paddingInlineStart: ENTRY_GUTTER,
    paddingInlineEnd: space[3],
    paddingBottom: space[3],
  },
  entryThreads: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    margin: 0,
    paddingInlineStart: ENTRY_GUTTER,
    paddingInlineEnd: space[3],
    paddingTop: 0,
    paddingBottom: space[3],
    listStyle: 'none',
  },
  /** A thread with no review to sit under is its own row. */
  orphanThread: { padding: space[3] },
  revealOnRowHover: {
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover')]: 1,
      ':focus-visible': 1,
    },
  },
  sectionStack: { display: 'flex', flexDirection: 'column', gap: space[3] },
  sectionStackEmbedded: { gap: space[2] },

  /** The comment well, holding its submit at the bottom right like the chat composer. */
  composer: { position: 'relative' },
  composerActions: {
    position: 'absolute',
    insetInlineEnd: COMPOSER_ACTION_INSET,
    insetBlockEnd: COMPOSER_ACTION_INSET,
    display: 'flex',
  },
  composerDock: {
    flexShrink: 0,
    paddingTop: space[4],
    paddingBottom: 'calc(1rem + var(--safe-area-bottom))',
  },

  /** The labelled and the icon-only form of one action; the tab's width picks. */
  wideOnly: { display: { default: 'contents', [NARROW]: 'none' } },
  narrowOnly: { display: { default: 'none', [NARROW]: 'contents' } },
});

export type PrTabViewState = 'loading' | 'ready' | 'error';

export interface PrTabViewData {
  pullRequest: GitHubPullRequestDetails;
  reviewThreads: GitHubReviewThread[];
  reviews: GitHubReview[];
  issueComments: GitHubIssueComment[];
  checkRuns: GitHubCheckRunsSummary;
  mergeQueueCheckRuns?: GitHubCheckRunsSummary | null;
  environments?: GitHostEnvironmentDeployment[];
  changes?: UseGitHubPrDiffResult & {
    selection: PrCommitSelection;
    onSelectionChange: (selection: PrCommitSelection) => void;
  };
}

export interface PrTabViewProps {
  provider?: GitHostKind;
  baseUrl?: string;
  repoFullName: string;
  prNumber: number;
  /** Optional initial sub-tab for embedded fixtures and previews. */
  initialTab?: 'summary' | 'changes';
  state: PrTabViewState;
  data?: PrTabViewData | null;
  error?: string | null;
  isRefreshing?: boolean;
  isPostingComment?: boolean;
  checksPermissionError?: boolean;
  leadingSlot?: React.ReactNode;
  headerActionsSlot?: React.ReactNode;
  /** Apply Electron top-bar drag region and Windows caption padding to the header. */
  windowTopChrome?: boolean;
  /** Reserve left titlebar clearance for macOS traffic lights when occupying the window's top-left corner. */
  macOSTitlebarInset?: boolean;
  mergeMethod?: GitHubMergeMethod;
  isMerging?: boolean;
  isUpdatingMergeQueue?: boolean;
  isUpdatingState?: boolean;
  isMarkingReady?: boolean;
  isDeletingBranch?: boolean;
  approvedByViewer?: boolean;
  approvalsCount?: number;
  isUpdatingApproval?: boolean;
  /** `null` while we're still probing GitHub for branch existence, `true`
   *  when it's confirmed present, `false` when the branch is gone. */
  branchExists?: boolean | null;
  /** Whether this PR/MR is associated with the current session's branch (controls unavailable copy). */
  isAssociated?: boolean;
  /** Switches default PR link destination to the system browser and opens this PR externally. */
  onPreferExternalBrowser?: () => void;
  /** Opens Settings → Integrations for the current git host (GitHub / GitLab). */
  onOpenGitHostSettings?: () => void;
  /** Opens Settings → General so the user can adjust the default PR link destination. */
  onOpenLinkSettings?: () => void;
  /** May return the reload's promise; the failure panel's Retry tracks it. */
  onRefresh?: () => void | Promise<unknown>;
  onPostComment?: (body: string) => Promise<void> | void;
  onReplyThread?: (input: { thread: GitHubReviewThread; body: string }) => Promise<void> | void;
  onResolveThread?: (input: {
    thread: GitHubReviewThread;
    resolved: boolean;
  }) => Promise<void> | void;
  onToggleApproval?: () => Promise<void> | void;
  onGrantChecksPermission?: () => void;
  onSelectMergeMethod?: (method: GitHubMergeMethod) => void;
  onMerge?: (method: GitHubMergeMethod) => void | Promise<void>;
  onEnableAutoMerge?: (method: GitHubMergeMethod) => void | Promise<void>;
  onDisableAutoMerge?: () => void | Promise<void>;
  onDequeuePullRequest?: () => void | Promise<void>;
  onSetState?: (state: 'open' | 'closed') => void | Promise<void>;
  onMarkReadyForReview?: () => void | Promise<void>;
  onDeleteBranch?: () => void | Promise<void>;
  /**
   * Dispatch the agent "resolve conflicts" prompt (same one the info-bar
   * "Resolve Conflicts" button sends). Provided only while the action is
   * offerable; when absent a conflicted PR shows the disabled merge, and the
   * merge card says why.
   */
  onResolveConflicts?: () => void;
  /** The resolve-conflicts dispatch is in flight — show loading, block clicks. */
  isResolvingConflicts?: boolean;
  /**
   * Landing / marketing frames: drop the chrome header + branch row, tighten
   * spacing, and fill a fixed host height (internal scroll if needed).
   */
  embedded?: boolean;
  className?: string;
}

type RelativeTimeT = (key: string, fallback: string, opts?: Record<string, unknown>) => string;

const formatRelativeTime = formatGitHubRelativeTime;

function prToBadgeMeta(pr: GitHubPullRequestDetails): PullRequestBadgeMeta {
  return {
    url: pr.htmlUrl,
    status: derivePrDisplayStatusFromDetails(pr),
  };
}

function UserAvatar({
  user,
  size = 'medium',
}: {
  user: { login: string; avatarUrl: string } | null | undefined;
  size?: AvatarSize;
}) {
  const login = user?.login ?? 'ghost';
  return (
    <Avatar.Root size={size}>
      <CachedAvatarImage src={user?.avatarUrl} alt={login} />
      <Avatar.Fallback>{login.slice(0, 2).toUpperCase()}</Avatar.Fallback>
    </Avatar.Root>
  );
}

/** "Open on GitHub / GitLab": a quiet glyph link at the end of a row. */
function GitHubLink({
  href,
  label,
  pushEnd,
  revealOnHover,
  provider,
}: {
  href: string;
  label: string;
  pushEnd?: boolean;
  /** Show only while the row is hovered or the link focused. */
  revealOnHover?: boolean;
  provider?: GitHostKind;
}) {
  const presentation = provider
    ? getGitHostPresentation(provider)
    : resolveGitHostPresentationFromUrl(href);
  const BrandIcon = presentation.BrandIcon;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={label}
      {...stylex.props(
        styles.iconLink,
        pushEnd && styles.pushEnd,
        revealOnHover && styles.revealOnRowHover
      )}
    >
      <BrandIcon {...stylex.props(styles.glyph12)} />
    </a>
  );
}

/** A branch name that copies itself; `role` names which end of the PR it is. */
function BranchChip({ role, value }: { role: 'base' | 'head'; value: string }) {
  const { writeTextToClipboard } = useWindowClipboard();
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(async () => {
    if (!value) return;
    if (!(await writeTextToClipboard(value))) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }, [writeTextToClipboard, value]);
  const roleLabel =
    role === 'base' ? t('sessions.prTab.base', 'Base') : t('sessions.prTab.head', 'Head');
  const copyLabel = `${roleLabel} · ${t('sessions.prTab.copyBranch', 'Copy branch name')}`;
  return (
    <button
      type="button"
      onClick={handleCopy}
      title={copied ? t('common.copied', 'Copied') : `${roleLabel}: ${value}`}
      aria-label={copied ? t('common.copied', 'Copied') : copyLabel}
      {...stylex.props(styles.branchChip, role === 'base' && styles.branchChipBase)}
    >
      {copied ? t('common.copied', 'Copied') : value}
    </button>
  );
}

const STATE_PILL_STYLES = {
  open: styles.stateOpen,
  merged: styles.stateMerged,
  closed: styles.stateClosed,
  draft: styles.stateDraft,
  queued: styles.stateQueued,
} as const;

/** The one place the PR's state is a word; everywhere else it is a colour. */
function PrStateLine({
  pr,
  provider = 'github',
}: {
  pr: GitHubPullRequestDetails;
  provider?: GitHostKind;
}) {
  const { t } = useTranslation();
  const status = derivePrDisplayStatusFromDetails(pr);
  const meta = getGitHostPresentation(provider).getStatusVisual(status);
  const Icon = meta.icon;
  return (
    <div {...stylex.props(styles.stateLine)}>
      <span data-pr-state={status} {...stylex.props(styles.statePill, STATE_PILL_STYLES[status])}>
        <Icon {...stylex.props(styles.glyph12)} strokeWidth={2.25} aria-hidden />
        {t(meta.labelKey, meta.labelFallback)}
      </span>
      <span {...stylex.props(styles.refs)}>
        <BranchChip role="base" value={pr.baseRef} />
        <ArrowLeft {...stylex.props(styles.refArrow)} aria-hidden />
        <BranchChip role="head" value={pr.headRef} />
      </span>
    </div>
  );
}

function PrMetaLine({
  pr,
  lineStats,
}: {
  pr: GitHubPullRequestDetails;
  lineStats: PrLineStats | null;
}) {
  const { t } = useTranslation();
  const dot = (
    <span aria-hidden {...stylex.props(styles.metaDot)}>
      ·
    </span>
  );
  return (
    <div {...stylex.props(styles.meta)}>
      {pr.user && (
        <>
          <UserAvatar user={{ login: pr.user.login, avatarUrl: pr.user.avatarUrl }} size="mini" />
          <span {...stylex.props(styles.author)}>{pr.user.login}</span>
        </>
      )}
      <span>
        {t('sessions.prTab.opened', 'opened {{when}}', {
          when: formatRelativeTime(pr.createdAt, t),
        })}
      </span>
      {dot}
      <span>
        {t('sessions.prTab.commitsSummary', '{{count}} commits', {
          count: pr.commits,
        })}
      </span>
      {lineStats && (
        <>
          {dot}
          <span {...stylex.props(styles.additions)}>+{lineStats.additions}</span>
          <span {...stylex.props(styles.deletions)}>−{lineStats.deletions}</span>
        </>
      )}
      {dot}
      <span>
        {t('sessions.prTab.filesChanged', '{{count}} files', {
          count: pr.changedFiles,
        })}
      </span>
    </div>
  );
}

/**
 * The PR body, folded when it is taller than {@link DESCRIPTION_FOLD}. The fold
 * is measured, not guessed from the text: a short body with one big image is tall.
 */
function PrDescription({ body }: { body: string }) {
  const { t } = useTranslation();
  const contentRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return undefined;
    const measure = () => {
      const limit = parseFloat(window.getComputedStyle(el).fontSize) * 22;
      // Fold only when it hides a meaningful amount, never a line or two.
      setOverflows(el.scrollHeight > limit * 1.25);
    };
    measure();
    return observeResizeOnAnimationFrame(el, measure);
  }, []);

  const folded = overflows && !expanded;
  return (
    <>
      <div
        data-pr-description=""
        {...stylex.props(styles.description, folded && styles.descriptionFolded)}
      >
        <div ref={contentRef}>
          <SessionCommentMarkdown body={body} allowHtml />
        </div>
      </div>
      {overflows && (
        <div {...stylex.props(styles.descriptionToggle)}>
          <Button
            type="button"
            size="mini"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <ChevronDown
              {...stylex.props(styles.glyph12, styles.chevron, expanded && styles.chevronOpen)}
              aria-hidden
            />
            {expanded
              ? t('sessions.prTab.showLess', 'Show less')
              : t('sessions.prTab.showMore', 'Show more')}
          </Button>
        </div>
      )}
    </>
  );
}

function CheckRunIcon({ run }: { run: GitHubCheckRun }) {
  if (run.status !== 'completed') {
    return <Spinner {...stylex.props(styles.glyph14, styles.warning)} />;
  }
  if (run.conclusion === 'success' || run.conclusion === 'skipped') {
    return <CheckCircle2 {...stylex.props(styles.glyph14, styles.success)} />;
  }
  if (run.conclusion === 'failure' || run.conclusion === 'timed_out') {
    return <XCircle {...stylex.props(styles.glyph14, styles.danger)} />;
  }
  if (run.conclusion === 'cancelled') {
    return <MinusCircle {...stylex.props(styles.glyph14, styles.muted)} />;
  }
  return <CircleDashed {...stylex.props(styles.glyph14, styles.muted)} />;
}

const CheckRunRow = memo(function CheckRunRow({
  run,
  provider = 'github',
}: {
  run: GitHubCheckRun;
  provider?: GitHostKind;
}) {
  const { t } = useTranslation();
  return (
    <li {...stylex.props(styles.runRow, styles.ruled)}>
      <span {...stylex.props(styles.markSlot)}>
        <CheckRunIcon run={run} />
      </span>
      <span {...stylex.props(styles.truncate, styles.grow)} title={run.name}>
        {run.name}
      </span>
      {run.appName && <span {...stylex.props(styles.runApp)}>{run.appName}</span>}
      {run.htmlUrl && (
        <GitHubLink
          provider={provider}
          href={run.htmlUrl}
          label={
            provider === 'gitlab'
              ? t('sessions.prTab.openJobOnGitLab', 'Open job on GitLab')
              : t('sessions.prTab.openCheck', 'Open check on GitHub')
          }
        />
      )}
    </li>
  );
});

function ChecksPermissionNotice({
  onGrantChecksPermission,
}: {
  onGrantChecksPermission?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <section {...stylex.props(styles.notice, styles.noticeWarning)}>
      <ShieldAlert {...stylex.props(styles.mark, styles.warning)} />
      <div {...stylex.props(styles.noticeBody)}>
        <p {...stylex.props(styles.noticeTitle)}>
          {t('sessions.prTab.checksPermissionTitle', "Can't read CI checks")}
        </p>
        <p {...stylex.props(styles.noticeText)}>
          {t(
            'sessions.prTab.checksPermissionBody',
            'The GitHub App installation is missing the Checks read permission. Update it to show CI status here.'
          )}
        </p>
      </div>
      {onGrantChecksPermission && (
        <Button type="button" size="mini" variant="secondary" onClick={onGrantChecksPermission}>
          <Github {...stylex.props(styles.glyph12)} />
          {t('sessions.prTab.checksPermissionCta', 'Update permissions')}
        </Button>
      )}
    </section>
  );
}

function EntryHeader({
  user,
  verb,
  when,
  href,
  provider = 'github',
}: {
  user: { login: string; avatarUrl: string } | null;
  verb: React.ReactNode;
  when: string;
  href: string;
  provider?: GitHostKind;
}) {
  const { t } = useTranslation();
  const presentation = getGitHostPresentation(provider);
  const login = user?.login ?? 'ghost';
  return (
    <header {...stylex.props(styles.entryHeader)}>
      <UserAvatar user={user} size="small" />
      <span {...stylex.props(styles.entrySentence)}>
        <span {...stylex.props(styles.entryAuthor)}>{login}</span>
        {verb}
        {when && <span {...stylex.props(styles.entryMeta)}>{formatRelativeTime(when, t)}</span>}
      </span>
      <GitHubLink
        provider={provider}
        href={href}
        label={t(presentation.openExternalLabelKey, presentation.openExternalLabelFallback)}
        pushEnd
        revealOnHover
      />
    </header>
  );
}

const IssueCommentItem = memo(function IssueCommentItem({
  comment,
  provider = 'github',
}: {
  comment: GitHubIssueComment;
  provider?: GitHostKind;
}) {
  const { t } = useTranslation();
  return (
    <article {...stylex.props(stylex.defaultMarker(), styles.entry)}>
      <EntryHeader
        user={
          comment.user ? { login: comment.user.login, avatarUrl: comment.user.avatarUrl } : null
        }
        verb={
          <span {...stylex.props(styles.entryVerb)}>
            {t('sessions.prTab.commented', 'commented')}
          </span>
        }
        when={comment.createdAt}
        href={comment.htmlUrl}
        provider={provider}
      />
      <div {...stylex.props(styles.entryBody)}>
        <SessionCommentMarkdown body={comment.body} allowHtml />
      </div>
    </article>
  );
});

/**
 * What a review did, as the verb of its row. Only a verdict takes a colour, and
 * the word is the verdict: a glyph in front of "approved" said it twice.
 */
function ReviewVerb({ state }: { state: GitHubReview['state'] }) {
  const { t } = useTranslation();
  if (state === 'approved') {
    return (
      <span {...stylex.props(styles.entryVerb, styles.success)}>
        {t('sessions.prTab.reviewApproved', 'approved')}
      </span>
    );
  }
  if (state === 'changes_requested') {
    return (
      <span {...stylex.props(styles.entryVerb, styles.danger)}>
        {t('sessions.prTab.reviewChangesRequested', 'requested changes')}
      </span>
    );
  }
  if (state === 'dismissed') {
    return (
      <span {...stylex.props(styles.entryVerb)}>
        {t('sessions.prTab.reviewDismissed', 'dismissed')}
      </span>
    );
  }
  return (
    <span {...stylex.props(styles.entryVerb)}>
      {t('sessions.prTab.reviewCommented', 'commented')}
    </span>
  );
}

const ReviewSubmissionItem = memo(function ReviewSubmissionItem({
  review,
  threads,
  provider = 'github',
}: {
  review: GitHubReview;
  threads: GitHubReviewThread[];
  provider?: GitHostKind;
}) {
  const hasBody = review.body.trim().length > 0;
  return (
    <article {...stylex.props(stylex.defaultMarker(), styles.entry)}>
      <EntryHeader
        user={review.user ? { login: review.user.login, avatarUrl: review.user.avatarUrl } : null}
        verb={<ReviewVerb state={review.state} />}
        when={review.submittedAt ?? ''}
        href={review.htmlUrl}
        provider={provider}
      />
      {hasBody && (
        <div {...stylex.props(styles.entryBody)}>
          <SessionCommentMarkdown body={review.body} allowHtml />
        </div>
      )}
      {threads.length > 0 && (
        <ul {...stylex.props(styles.entryThreads)}>
          {threads.map((thread) => (
            <li key={`thread-${thread.id}`}>
              <GitHubCommentThread thread={thread} surface="inset" showAnchor provider={provider} />
            </li>
          ))}
        </ul>
      )}
    </article>
  );
});

type ConversationItem =
  | { kind: 'issue'; comment: GitHubIssueComment; createdAt: string }
  | { kind: 'review-thread'; thread: GitHubReviewThread; createdAt: string }
  | {
      kind: 'review';
      review: GitHubReview;
      threads: GitHubReviewThread[];
      createdAt: string;
    };

function buildConversation(
  issueComments: GitHubIssueComment[],
  reviewThreads: GitHubReviewThread[],
  reviews: GitHubReview[]
): ConversationItem[] {
  // Index reviews we have submission metadata for, then attach each thread to
  // its parent review via the root comment's pull_request_review_id. Threads
  // without a matching review (older reviews we didn't fetch, or comments
  // whose review submission got dropped) render as standalone rows.
  const reviewById = new Map<number, GitHubReview>();
  for (const review of reviews) reviewById.set(review.id, review);

  const threadsByReviewId = new Map<number, GitHubReviewThread[]>();
  const orphanThreads: GitHubReviewThread[] = [];
  for (const thread of reviewThreads) {
    const reviewId = thread.comments[0]?.pullRequestReviewId ?? null;
    if (reviewId !== null && reviewById.has(reviewId)) {
      const bucket = threadsByReviewId.get(reviewId);
      if (bucket) {
        bucket.push(thread);
      } else {
        threadsByReviewId.set(reviewId, [thread]);
      }
    } else {
      orphanThreads.push(thread);
    }
  }

  const items: ConversationItem[] = [];
  for (const comment of issueComments) {
    items.push({ kind: 'issue', comment, createdAt: comment.createdAt });
  }
  for (const thread of orphanThreads) {
    items.push({
      kind: 'review-thread',
      thread,
      createdAt: thread.comments[0]?.createdAt ?? '',
    });
  }
  for (const review of reviews) {
    const threads = threadsByReviewId.get(review.id) ?? [];
    // Drop submissions that carry no signal: empty body, no threads, and the
    // default "commented" state (GitHub's implicit auto-submission).
    if (!review.body.trim() && threads.length === 0 && review.state === 'commented') continue;
    items.push({
      kind: 'review',
      review,
      threads,
      createdAt: review.submittedAt ?? '',
    });
  }
  return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function mergeMethodShortLabel(method: GitHubMergeMethod, t: RelativeTimeT): string {
  if (method === 'squash') return t('sessions.prTab.mergeShortSquash', 'Squash');
  if (method === 'rebase') return t('sessions.prTab.mergeShortRebase', 'Rebase');
  return t('sessions.prTab.mergeShortMerge', 'Merge');
}

interface PrPrimaryActionProps {
  pr: GitHubPullRequestDetails;
  mergeMethod?: GitHubMergeMethod;
  isMerging?: boolean;
  isUpdatingMergeQueue?: boolean;
  isUpdatingState?: boolean;
  isMarkingReady?: boolean;
  isDeletingBranch?: boolean;
  branchExists?: boolean | null;
  onMerge?: (method: GitHubMergeMethod) => void | Promise<void>;
  onEnableAutoMerge?: (method: GitHubMergeMethod) => void | Promise<void>;
  onDisableAutoMerge?: () => void | Promise<void>;
  onDequeuePullRequest?: () => void | Promise<void>;
  onSelectMergeMethod?: (method: GitHubMergeMethod) => void;
  onSetState?: (state: 'open' | 'closed') => void | Promise<void>;
  onMarkReadyForReview?: () => void | Promise<void>;
  onDeleteBranch?: () => void | Promise<void>;
  onResolveConflicts?: () => void;
  isResolvingConflicts?: boolean;
  /** Portaled menu class — landing embeds pass portal tokens so menus match the dark demo shell. */
  menuContentClassName?: string;
}

function isPrBusy(
  p: Pick<
    PrPrimaryActionProps,
    'isMerging' | 'isUpdatingMergeQueue' | 'isUpdatingState' | 'isMarkingReady' | 'isDeletingBranch'
  >
): boolean {
  return Boolean(
    p.isMerging ||
    p.isUpdatingMergeQueue ||
    p.isUpdatingState ||
    p.isMarkingReady ||
    p.isDeletingBranch
  );
}

type Tone = 'success' | 'warning' | 'danger' | 'muted' | 'merged';

const TONE_STYLES = {
  success: styles.success,
  warning: styles.warning,
  danger: styles.danger,
  muted: styles.muted,
  merged: styles.merged,
} as const;

interface ChecksTally {
  state: 'none' | 'running' | 'failed' | 'passed' | 'other';
  total: number;
  running: number;
  failed: number;
}

function tallyChecks(checks: GitHubCheckRunsSummary | null): ChecksTally {
  const total = checks?.total ?? 0;
  if (!checks || total === 0) return { state: 'none', total: 0, running: 0, failed: 0 };
  const running = checks.runs.filter((run) => run.status !== 'completed').length;
  const failed = checks.runs.filter(
    (run) =>
      run.status === 'completed' && (run.conclusion === 'failure' || run.conclusion === 'timed_out')
  ).length;
  const state =
    checks.status === 'in_progress' || checks.status === 'queued'
      ? 'running'
      : checks.conclusion === 'failure'
        ? 'failed'
        : checks.conclusion === 'success'
          ? 'passed'
          : 'other';
  return { state, total, running, failed };
}

/**
 * The checks' say on a PR GitHub would merge. The card's verdict mark and the
 * header's merge glyph both read it, so the two can never disagree.
 */
function readyTone(tally: ChecksTally): Tone {
  if (tally.state === 'running') return 'warning';
  if (tally.state === 'failed') return 'danger';
  if (tally.state === 'other') return 'muted';
  return 'success';
}

/**
 * The PR's next step, top right, as one quiet joined control: the command and
 * its chevron are segments of one `ButtonGroup`, secondary, so it stands up
 * like every control without being the loudest thing on the page. The merge
 * glyph takes the checks' colour, so the button says whether merging is wise
 * before the card below says why. The chevron carries the merge method and
 * Close — closing is never the next step, so it never gets a button of its own.
 */
function PrPrimaryAction({
  provider = 'github',
  pr,
  checks,
  mergeMethod = 'merge',
  isMerging,
  isUpdatingMergeQueue,
  isUpdatingState,
  isMarkingReady,
  isDeletingBranch,
  branchExists,
  onMerge,
  onEnableAutoMerge,
  onDisableAutoMerge,
  onDequeuePullRequest,
  onSelectMergeMethod,
  onSetState,
  onMarkReadyForReview,
  onDeleteBranch,
  onResolveConflicts,
  isResolvingConflicts,
  menuContentClassName,
}: PrPrimaryActionProps & { checks: GitHubCheckRunsSummary | null; provider?: GitHostKind }) {
  const { t } = useTranslation();
  const isGitLab = provider === 'gitlab';
  const kind = resolveMergeKind(pr);
  const busy = isPrBusy({
    isMerging,
    isUpdatingMergeQueue,
    isUpdatingState,
    isMarkingReady,
    isDeletingBranch,
  });
  const canClose = Boolean(onSetState) && !pr.merged && pr.state !== 'closed';
  const closeLabel = isGitLab
    ? t('sessions.prTab.closeActionGitLab', 'Close merge request')
    : t('sessions.prTab.closeAction', 'Close pull request');
  const mergeQueueEnabled = Boolean(pr.mergeQueue?.enabled);

  const closeItem = canClose ? (
    <Menu.Item
      tone="destructive"
      icon={GitPullRequestClosed}
      onClick={() => void onSetState?.('closed')}
    >
      {closeLabel}
    </Menu.Item>
  ) : null;

  const chevron = (children: React.ReactNode) => (
    <Menu.Root>
      <Menu.Trigger
        render={
          <Button
            type="button"
            size="small"
            variant="secondary"
            icon
            disabled={busy}
            aria-label={t('sessions.prTab.moreActions', 'More actions')}
          />
        }
      >
        <ChevronDown {...stylex.props(styles.fill)} />
      </Menu.Trigger>
      <Menu.Content align="end" className={menuContentClassName}>
        {children}
      </Menu.Content>
    </Menu.Root>
  );

  /** A command with, when there is anything to put there, its chevron. */
  const split = (command: React.ReactNode, menu: React.ReactNode, attr?: boolean) =>
    menu ? (
      <ButtonGroup data-pr-merge-action={attr ? '' : undefined}>
        {command}
        {chevron(menu)}
      </ButtonGroup>
    ) : (
      command
    );

  const mergeMethodMenu = (
    <>
      <Menu.GroupLabel>
        {t('sessions.prTab.chooseMergeMethod', 'Choose merge method')}
      </Menu.GroupLabel>
      <Menu.RadioGroup
        value={mergeMethod}
        onValueChange={(value: string) => onSelectMergeMethod?.(value as GitHubMergeMethod)}
      >
        {PR_MERGE_METHODS.map((method) => (
          <Menu.RadioItem key={method.value} value={method.value}>
            {t(method.labelKey, method.labelFallback)}
          </Menu.RadioItem>
        ))}
      </Menu.RadioGroup>
      {closeItem && (
        <>
          <Menu.Separator />
          {closeItem}
        </>
      )}
    </>
  );

  const joinMenu = (primaryItem: React.ReactNode) =>
    primaryItem || closeItem ? (
      <>
        {primaryItem}
        {primaryItem && closeItem ? <Menu.Separator /> : null}
        {closeItem}
      </>
    ) : null;

  if (kind === 'queued' || kind === 'auto-merge') {
    const queued = kind === 'queued';
    const menuItem = queued
      ? onDequeuePullRequest && (
          <Menu.Item onClick={() => void onDequeuePullRequest()}>
            {t('sessions.prTab.removeFromQueue', 'Remove from queue')}
          </Menu.Item>
        )
      : onDisableAutoMerge &&
        pr.autoMerge?.viewerCanDisable !== false && (
          <Menu.Item onClick={() => void onDisableAutoMerge()}>
            {t('sessions.prTab.disableAutoMerge', 'Cancel auto-merge')}
          </Menu.Item>
        );
    return split(
      <Button type="button" size="small" variant="secondary" disabled>
        {isUpdatingMergeQueue ? (
          <Spinner {...stylex.props(styles.glyph14)} />
        ) : (
          <GitMerge
            {...stylex.props(
              styles.glyph14,
              queued
                ? pr.mergeQueue?.entry?.state === 'UNMERGEABLE'
                  ? styles.danger
                  : styles.merged
                : styles.warning
            )}
          />
        )}
        {queued
          ? t('sessions.prTab.queuedToMerge', 'Queued to merge')
          : t('sessions.prTab.autoMergeEnabled', 'Auto-merge on')}
      </Button>,
      joinMenu(menuItem),
      true
    );
  }

  if (kind === 'ready' && onMerge) {
    return split(
      <Button
        type="button"
        size="small"
        variant="secondary"
        onClick={() => void onMerge(mergeMethod)}
        disabled={busy}
      >
        {isMerging ? (
          <Spinner {...stylex.props(styles.glyph14)} />
        ) : (
          <GitMerge
            {...stylex.props(
              styles.glyph14,
              TONE_STYLES[pr.mergeQueue?.recentFailure ? 'danger' : readyTone(tallyChecks(checks))]
            )}
          />
        )}
        {mergeQueueEnabled
          ? t('sessions.prTab.mergeWhenReady', 'Merge when ready')
          : mergeMethodShortLabel(mergeMethod, t)}
      </Button>,
      mergeQueueEnabled ? closeItem : mergeMethodMenu,
      true
    );
  }

  if (kind === 'blocked' && pr.autoMerge?.viewerCanEnable && onEnableAutoMerge) {
    return split(
      <Button
        type="button"
        size="small"
        variant="secondary"
        onClick={() => void onEnableAutoMerge(mergeMethod)}
        disabled={busy}
      >
        {isUpdatingMergeQueue ? (
          <Spinner {...stylex.props(styles.glyph14)} />
        ) : (
          <GitMerge {...stylex.props(styles.glyph14, styles.warning)} />
        )}
        {mergeQueueEnabled
          ? t('sessions.prTab.mergeWhenReady', 'Merge when ready')
          : t('sessions.prTab.enableAutoMerge', 'Enable auto-merge')}
      </Button>,
      mergeQueueEnabled ? closeItem : mergeMethodMenu,
      true
    );
  }

  // Conflict, while the owning session offers the agent's "Resolve conflicts"
  // (shared 1:1 with the info-bar button, same prompt and pending): the next
  // step, so it reads as an ordinary enabled command. The card carries the red.
  if (kind === 'conflict' && (onResolveConflicts || isResolvingConflicts)) {
    const resolving = Boolean(isResolvingConflicts);
    return split(
      <Button
        type="button"
        size="small"
        variant="secondary"
        onClick={onResolveConflicts}
        disabled={resolving || busy || !onResolveConflicts}
      >
        {resolving && <Spinner {...stylex.props(styles.glyph14)} />}
        {t('sessions.prTab.resolveConflicts', 'Resolve conflicts')}
      </Button>,
      closeItem
    );
  }

  // Blocked, still checking, or a conflict nobody here can resolve: merge stays
  // in place, disabled, so the header keeps its shape; the card below says why.
  if ((kind === 'blocked' || kind === 'checking' || kind === 'conflict') && onMerge) {
    return split(
      <Button
        type="button"
        size="small"
        variant="secondary"
        disabled
        title={
          kind === 'blocked'
            ? t(
                'sessions.prTab.mergeBlocked',
                'Merging is blocked — required reviews, failing checks, or the branch is behind.'
              )
            : kind === 'conflict'
              ? isGitLab
                ? t(
                    'sessions.prTab.mergeConflictBodyGitLab',
                    'This branch has conflicts that must be resolved on GitLab or your local repo before merging.'
                  )
                : t(
                    'sessions.prTab.mergeConflictBody',
                    'This branch has conflicts that must be resolved on GitHub or your local repo before merging.'
                  )
              : t('sessions.prTab.mergeChecking', 'Checking if the branch can be merged…')
        }
      >
        <GitMerge {...stylex.props(styles.glyph14)} />
        {mergeQueueEnabled
          ? t('sessions.prTab.mergeWhenReady', 'Merge when ready')
          : mergeMethodShortLabel(mergeMethod, t)}
      </Button>,
      closeItem
    );
  }

  if (kind === 'draft' && onMarkReadyForReview) {
    return split(
      <Button
        type="button"
        size="small"
        variant="secondary"
        onClick={() => void onMarkReadyForReview()}
        disabled={busy}
      >
        {/* The state pill already says draft; the command needs no second glyph. */}
        {isMarkingReady && <Spinner {...stylex.props(styles.glyph14)} />}
        {t('sessions.prTab.readyForReview', 'Ready for review')}
      </Button>,
      closeItem
    );
  }

  if (kind === 'closed' && onSetState) {
    return (
      <Button
        type="button"
        size="small"
        variant="secondary"
        onClick={() => void onSetState('open')}
        disabled={busy}
      >
        {isUpdatingState ? (
          <Spinner {...stylex.props(styles.glyph14)} />
        ) : (
          <GitPullRequestArrow {...stylex.props(styles.glyph14)} />
        )}
        {t('sessions.prTab.reopen', 'Reopen')}
      </Button>
    );
  }

  // Merged — only the delete-branch affordance, and only while the branch lives.
  if (kind === 'merged') {
    const canDeleteBranch =
      Boolean(onDeleteBranch) && branchExists === true && pr.headRef !== pr.baseRef;
    if (!canDeleteBranch) return null;
    const label = t('sessions.prTab.deleteBranch', 'Delete branch');
    // A narrow tab keeps the action and drops its label: the icon-only form is
    // a square Button of its own rather than the labelled one squeezed.
    return (
      <>
        <span {...stylex.props(styles.wideOnly)}>
          <Button
            type="button"
            size="small"
            variant="secondary"
            onClick={() => void onDeleteBranch?.()}
            disabled={busy}
            title={label}
          >
            {isDeletingBranch ? (
              <Spinner {...stylex.props(styles.glyph14)} />
            ) : (
              <Trash2 {...stylex.props(styles.glyph14)} />
            )}
            {label}
          </Button>
        </span>
        <span {...stylex.props(styles.narrowOnly)}>
          <Button
            type="button"
            size="small"
            variant="secondary"
            icon
            onClick={() => void onDeleteBranch?.()}
            disabled={busy}
            aria-label={label}
            title={label}
          >
            {isDeletingBranch ? (
              <Spinner {...stylex.props(styles.fill)} />
            ) : (
              <Trash2 {...stylex.props(styles.fill)} />
            )}
          </Button>
        </span>
      </>
    );
  }

  // No merge callback but still closeable (e.g. read-only merge state).
  if (canClose) {
    return (
      <Button
        type="button"
        size="small"
        variant="secondary"
        tone="destructive"
        onClick={() => void onSetState?.('closed')}
        disabled={busy}
      >
        {isUpdatingState ? (
          <Spinner {...stylex.props(styles.glyph14)} />
        ) : (
          <GitPullRequestClosed {...stylex.props(styles.glyph14)} />
        )}
        {closeLabel}
      </Button>
    );
  }

  return null;
}

/**
 * One verdict per state: a headline naming the fact that matters most, a mark
 * in that headline's tone (none where the state pill already says it), and a
 * neutral line of context under it. The context never carries a colour of its
 * own, so a card cannot say "ready" and "failed" at once.
 */
type Verdict = { mark: React.ReactNode; title: string; detail: string | null };

function countChecks(total: number, t: RelativeTimeT): string {
  return total === 1
    ? t('sessions.prTab.checksCountOne', '1 check')
    : t('sessions.prTab.checksCount', '{{count}} checks', { count: total });
}

/** The checks as neutral context under a verdict about something else. */
function checksContext(tally: ChecksTally, t: RelativeTimeT): string | null {
  const count = countChecks(tally.total, t);
  switch (tally.state) {
    case 'none':
      return null;
    case 'running':
      return `${t('sessions.prTab.checksRunning', 'Checks running')} · ${count}`;
    case 'passed':
      return `${t('sessions.prTab.checksPassed', 'All checks passed')} · ${count}`;
    case 'failed':
      return tally.failed > 0
        ? t('sessions.prTab.checksFailedOf', '{{failed}} of {{total}} checks failed', {
            failed: tally.failed,
            total: tally.total,
          })
        : `${t('sessions.prTab.checksFailed', 'Some checks failed')} · ${count}`;
    case 'other':
      return count;
  }
  return assertNever(tally.state);
}

function markOf(Icon: typeof CheckCircle2, tone: Tone): React.ReactNode {
  return <Icon {...stylex.props(styles.glyph16, TONE_STYLES[tone])} />;
}

/** A PR GitHub would merge: the checks decide what the headline says. */
function readyVerdict(tally: ChecksTally, t: RelativeTimeT): Verdict {
  const tone = readyTone(tally);
  const stillMerges = `${t('sessions.prTab.verdictCanStillMerge', 'Can still merge')} · ${countChecks(tally.total, t)}`;
  if (tally.state === 'failed') {
    return {
      mark: markOf(XCircle, tone),
      title:
        tally.failed === 0
          ? t('sessions.prTab.checksFailed', 'Some checks failed')
          : tally.failed === 1
            ? t('sessions.prTab.verdictCheckFailedOne', '1 check failed')
            : t('sessions.prTab.verdictChecksFailed', '{{count}} checks failed', {
                count: tally.failed,
              }),
      detail: stillMerges,
    };
  }
  if (tally.state === 'running') {
    return {
      mark: <Spinner {...stylex.props(styles.glyph16, TONE_STYLES[tone])} />,
      title:
        tally.running === 0
          ? t('sessions.prTab.checksRunning', 'Checks running')
          : tally.running === 1
            ? t('sessions.prTab.verdictCheckRunningOne', '1 check running')
            : t('sessions.prTab.verdictChecksRunning', '{{count}} checks running', {
                count: tally.running,
              }),
      detail: stillMerges,
    };
  }
  return {
    mark: markOf(tally.state === 'other' ? CircleDashed : CheckCircle2, tone),
    title: t('sessions.prTab.verdictReady', 'Ready to merge'),
    detail: checksContext(tally, t),
  };
}

function mergeQueueEntryStateDetail(
  state: GitHubMergeQueueEntryState | null | undefined,
  t: RelativeTimeT
): string {
  switch (state) {
    case 'AWAITING_CHECKS':
      return t('sessions.prTab.verdictQueuedAwaitingChecks', 'Waiting for merge queue checks');
    case 'MERGEABLE':
      return t('sessions.prTab.verdictQueuedMergeable', 'Checks passed — waiting to merge');
    case 'LOCKED':
      return t('sessions.prTab.verdictQueuedLocked', 'Locked while merging');
    case 'UNMERGEABLE':
      return t(
        'sessions.prTab.verdictQueuedUnmergeable',
        'Merge queue checks failed — removing from queue'
      );
    default:
      return t('sessions.prTab.verdictQueuedDetail', 'Waiting in the merge queue');
  }
}

function withQueueMergeMethod(
  detail: string | null,
  pr: GitHubPullRequestDetails,
  t: RelativeTimeT
): string | null {
  const queueMethod = pr.mergeQueue?.enabled ? pr.mergeQueue.mergeMethod : null;
  if (!queueMethod) return detail;
  const methodLabel = mergeMethodShortLabel(queueMethod, t);
  return detail ? `${methodLabel} · ${detail}` : methodLabel;
}

function mergeVerdict(
  kind: MergeKind,
  tally: ChecksTally,
  t: RelativeTimeT,
  pr: GitHubPullRequestDetails,
  provider: GitHostKind = 'github',
  mqTally?: ChecksTally
): Verdict {
  const detail = checksContext(tally, t);
  const mqContext = mqTally ? checksContext(mqTally, t) : null;
  const recentFailure = pr.mergeQueue?.recentFailure;
  const mqFailureSummary = mqTally?.state === 'failed' ? mqContext : null;
  const mqFailureDetail = recentFailure
    ? `${mqFailureSummary ?? t('sessions.prTab.verdictMergeQueueRemoved', 'Removed from merge queue')}${recentFailure.reason ? ` · ${recentFailure.reason}` : ''}`
    : null;
  switch (kind) {
    case 'ready': {
      if (mqFailureDetail && tally.state !== 'failed') {
        return {
          mark: markOf(XCircle, 'danger'),
          title: t('sessions.prTab.verdictMergeQueueFailed', 'Merge queue checks failed'),
          detail: withQueueMergeMethod(mqFailureDetail, pr, t),
        };
      }
      const verdict = readyVerdict(tally, t);
      return pr.mergeQueue?.enabled
        ? { ...verdict, detail: withQueueMergeMethod(verdict.detail, pr, t) }
        : verdict;
    }
    case 'queued': {
      const position = pr.mergeQueue?.entry?.position;
      const entryState = pr.mergeQueue?.entry?.state ?? null;
      const stateDetail = mergeQueueEntryStateDetail(entryState, t);
      const isFailing = entryState === 'UNMERGEABLE' || mqTally?.state === 'failed';
      const mqSummary =
        mqTally && mqTally.total > 0
          ? (entryState === 'AWAITING_CHECKS' && mqTally.state === 'running') ||
            (entryState === 'MERGEABLE' && mqTally.state === 'passed')
            ? countChecks(mqTally.total, t)
            : mqContext
          : null;
      const combinedDetail = mqSummary ? `${stateDetail} · ${mqSummary}` : stateDetail;
      return {
        mark: markOf(GitMerge, isFailing ? 'danger' : 'merged'),
        title:
          position != null
            ? t('sessions.prTab.verdictQueuedPosition', 'Queued to merge (#{{position}})', {
                position,
              })
            : t('sessions.prTab.verdictQueued', 'Queued to merge'),
        detail: withQueueMergeMethod(combinedDetail, pr, t),
      };
    }
    case 'auto-merge':
      return {
        mark: markOf(GitMerge, 'warning'),
        title: pr.mergeQueue?.enabled
          ? t('sessions.prTab.verdictAutoMerge', 'Will merge when ready')
          : t('sessions.prTab.verdictAutoMergeStandard', 'Auto-merge enabled'),
        detail: withQueueMergeMethod(
          mqFailureDetail ??
            detail ??
            (pr.mergeQueue?.enabled
              ? t(
                  'sessions.prTab.verdictAutoMergeQueueDetail',
                  'Will enter the merge queue once requirements are met'
                )
              : t(
                  'sessions.prTab.verdictAutoMergeDetail',
                  'Will merge automatically once requirements are met'
                )),
          pr,
          t
        ),
      };
    case 'conflict':
      return {
        mark: markOf(AlertCircle, 'danger'),
        title: t('sessions.prTab.verdictConflict', 'Conflicts with the base branch'),
        detail,
      };
    case 'blocked':
      return {
        mark: markOf(ShieldAlert, 'warning'),
        title: t('sessions.prTab.verdictBlocked', 'Merging is blocked'),
        detail: mqFailureDetail ?? detail,
      };
    case 'checking':
      return {
        mark: <Spinner {...stylex.props(styles.glyph16, styles.muted)} />,
        title: t('sessions.prTab.mergeChecking', 'Checking if the branch can be merged…'),
        detail: mqFailureDetail ?? detail,
      };
    case 'draft':
      // The state pill is the one draft glyph; the headline says it in words.
      return {
        mark: null,
        title: t('sessions.prTab.verdictDraft', 'Draft — not ready for review'),
        detail,
      };
    case 'merged':
      return {
        mark: markOf(GitMerge, 'merged'),
        title:
          provider === 'gitlab'
            ? t('sessions.prTab.mergedAlreadyGitLab', 'Merge request merged')
            : t('sessions.prTab.mergedAlready', 'Pull request merged'),
        detail,
      };
    case 'closed':
      return {
        mark: markOf(GitPullRequestClosed, 'danger'),
        title: t('sessions.prTab.closed', 'Closed without merging'),
        detail,
      };
  }
  return assertNever(kind);
}

function assertNever(value: never): never {
  throw new Error(`Unhandled merge state: ${String(value)}`);
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function EnvironmentAction({
  environments,
  menuContentClassName,
}: {
  environments: readonly GitHostEnvironmentDeployment[];
  menuContentClassName?: string;
}) {
  const { t } = useTranslation();
  if (environments.length === 1) {
    const env = environments[0]!;
    return (
      <Button
        render={<a href={env.url} target="_blank" rel="noreferrer" />}
        nativeButton={false}
        variant="secondary"
        size="small"
        title={`${env.name} — ${env.url}`}
        data-pr-environment-link=""
      >
        <ExternalLink aria-hidden {...stylex.props(styles.glyph14)} />
        {t('sessions.prTab.viewEnvironment', 'View app')}
      </Button>
    );
  }
  return (
    <Menu.Root>
      <Menu.Trigger
        render={
          <Button type="button" variant="secondary" size="small" data-pr-environment-menu="" />
        }
      >
        <ExternalLink aria-hidden {...stylex.props(styles.glyph14)} />
        {t('sessions.prTab.viewEnvironments', 'Environments ({{count}})', {
          count: environments.length,
        })}
        <ChevronDown aria-hidden {...stylex.props(styles.glyph14, styles.muted)} />
      </Menu.Trigger>
      <Menu.Content align="end" className={menuContentClassName}>
        {environments.map((env) => (
          <Menu.LinkItem
            key={env.id}
            href={env.url}
            target="_blank"
            rel="noreferrer"
            icon={ExternalLink}
            title={env.url}
          >
            {env.name}
          </Menu.LinkItem>
        ))}
      </Menu.Content>
    </Menu.Root>
  );
}

/**
 * "Can this merge, and what is left?" answered in one place: the verdict and
 * the checks behind it. It replaces a checks card and a separate conflict /
 * blocked notice; the action it allows stays in the header, where it is
 * reachable without scrolling.
 */
function MergeCard({
  pr,
  checks,
  mergeQueueChecks = null,
  provider = 'github',
}: {
  pr: GitHubPullRequestDetails;
  checks: GitHubCheckRunsSummary | null;
  mergeQueueChecks?: GitHubCheckRunsSummary | null;
  provider?: GitHostKind;
}) {
  const { t } = useTranslation();
  const kind = resolveMergeKind(pr);
  const tally = tallyChecks(checks);
  const mqTally = tallyChecks(mergeQueueChecks);
  const mqRuns = mergeQueueChecks?.runs ?? [];
  const headRuns = checks?.runs ?? [];
  const total = mqRuns.length + headRuns.length;
  const verdict = mergeVerdict(kind, tally, t, pr, provider, mqTally);
  // Collapse the run list once everything is green — the detail line already
  // says so; expand by default when head or merge queue checks need attention.
  const entryState = pr.mergeQueue?.entry?.state;
  const needsAttention =
    (tally.total > 0 && tally.state !== 'passed') ||
    mqTally.state === 'failed' ||
    mqTally.state === 'running' ||
    entryState === 'UNMERGEABLE' ||
    entryState === 'AWAITING_CHECKS' ||
    Boolean(pr.mergeQueue?.recentFailure);
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const open = userExpanded ?? needsAttention;

  const summary = (
    <>
      {verdict.mark && <span {...stylex.props(styles.markSlot)}>{verdict.mark}</span>}
      <span {...stylex.props(styles.verdict)}>
        <span {...stylex.props(styles.verdictTitle)}>{verdict.title}</span>
        {verdict.detail && (
          <span {...stylex.props(styles.verdictDetail)}>
            <span {...stylex.props(styles.truncate)}>{verdict.detail}</span>
          </span>
        )}
      </span>
      {total > 0 && (
        <ChevronDown
          {...stylex.props(
            styles.glyph14,
            styles.muted,
            styles.chevron,
            open && styles.chevronOpen
          )}
          aria-hidden
        />
      )}
    </>
  );

  return (
    <section data-pr-merge-card={kind} {...stylex.props(styles.card)}>
      <div {...stylex.props(styles.mergeRow)}>
        {total > 0 ? (
          <button
            type="button"
            onClick={() => setUserExpanded(!open)}
            aria-expanded={open}
            {...stylex.props(styles.checksToggle)}
          >
            {summary}
          </button>
        ) : (
          <div {...stylex.props(styles.checksToggle, styles.checksStatic)}>{summary}</div>
        )}
      </div>
      {open && total > 0 && (
        <ul {...stylex.props(styles.list)}>
          {mqRuns.length > 0 && (
            <>
              <li data-pr-merge-queue-checks-header="" {...stylex.props(styles.checksGroupHeader)}>
                {t('sessions.prTab.mergeQueueChecks', 'Merge queue checks')}
              </li>
              {mqRuns.map((run) => (
                <CheckRunRow key={`mq-${run.id}`} run={run} provider={provider} />
              ))}
              {headRuns.length > 0 && (
                <li data-pr-head-checks-header="" {...stylex.props(styles.checksGroupHeader)}>
                  {t('sessions.prTab.pullRequestChecks', 'Pull request checks')}
                </li>
              )}
            </>
          )}
          {headRuns.map((run) => (
            <CheckRunRow key={run.id} run={run} provider={provider} />
          ))}
        </ul>
      )}
    </section>
  );
}

function PrBodySkeleton() {
  return (
    <div {...stylex.props(styles.skeleton)}>
      <Skeleton width="66%" height={20} />
      <Skeleton width="50%" height={16} />
      <Skeleton shape="block" width="100%" height={96} />
      <Skeleton shape="block" width="100%" height={64} />
    </div>
  );
}

/** Rows the comment box grows to before it starts scrolling. */
const COMPOSER_MAX_ROWS = 11;

function Composer({
  value,
  onValueChange,
  isPending,
  onSubmit,
}: {
  /**
   * The draft is owned by the view, not this box: when a failed reload hides
   * the composer, the text survives and comes back with the next ready state.
   */
  value: string;
  onValueChange: (value: string) => void;
  isPending: boolean;
  onSubmit: (body: string) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const canSubmit = value.trim().length > 0 && !isPending;

  // Grow the textarea with its content up to COMPOSER_MAX_ROWS, then scroll.
  // No manual resize handle — height tracks the text.
  const autosize = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const computed = window.getComputedStyle(el);
    const lineHeight = parseFloat(computed.lineHeight) || 20;
    const paddingY = parseFloat(computed.paddingTop) + parseFloat(computed.paddingBottom);
    const borderY = parseFloat(computed.borderTopWidth) + parseFloat(computed.borderBottomWidth);
    const maxHeight = lineHeight * COMPOSER_MAX_ROWS + paddingY + borderY;
    const next = Math.min(el.scrollHeight + borderY, maxHeight);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight + borderY > maxHeight ? 'auto' : 'hidden';
  }, []);

  useEffect(() => {
    autosize();
  }, [autosize, value]);

  // Re-measure when the width changes. The desktop side panel keeps this tab
  // mounted while collapsed, so the first measure can happen at ~0 width: the
  // wrapped placeholder pins the box at the max height, and without this the
  // stale height survives the panel expanding. Height-only changes come from
  // autosize itself or typing and must not retrigger the observer.
  const lastWidthRef = useRef(-1);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return undefined;
    lastWidthRef.current = el.clientWidth;
    return observeResizeOnAnimationFrame(el, () => {
      if (el.clientWidth === lastWidthRef.current) return;
      lastWidthRef.current = el.clientWidth;
      autosize();
    });
  }, [autosize]);

  const submit = useCallback(async () => {
    const body = value.trim();
    if (!body || isPending) return;
    try {
      await onSubmit(body);
    } catch {
      // The container already toasted the failure; the draft stays.
      return;
    }
    onValueChange('');
  }, [isPending, onSubmit, onValueChange, value]);

  return (
    <div {...stylex.props(styles.composer)}>
      <Textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        placeholder={t('sessions.prTab.composerPlaceholder', 'Leave a comment')}
        rows={2}
        resize="none"
        disabled={isPending}
        // Layout only: the text keeps clear of the submit sitting in the well.
        style={{ paddingBottom: COMPOSER_ACTION_ROOM }}
      />
      <div {...stylex.props(styles.composerActions)}>
        {/* The header's merge is the view's one primary; a comment is secondary. */}
        <Button
          type="button"
          size="mini"
          variant="secondary"
          onClick={() => void submit()}
          disabled={!canSubmit}
        >
          {isPending && <Spinner {...stylex.props(styles.glyph14)} />}
          {t('sessions.prTab.composerSubmit', 'Comment')}
        </Button>
      </div>
    </div>
  );
}

/**
 * The degraded face of a failed load — the same danger notice the surface has
 * always used, but no longer a dead end. The tab exists because this session
 * recorded a PR, so the notice keeps that context: the title says what failed,
 * the body says a PR was found and where it can still be viewed, and the two
 * actions that can still work — open on GitHub, retry the load — get visible
 * pending feedback. The verbatim error stays visible as a quiet detail line —
 * when it is a GitHub 404, a hedged hint names the other likely cause (the Lody
 * GitHub App lacking repo access) and offers the install/access page as the one
 * repair the user can actually run. Nothing here asserts webhook association or
 * write access.
 */
function PrDetailsUnavailable({
  provider = 'github',
  isAssociated = true,
  githubUrl,
  error,
  isRefreshing,
  onRetry,
  onReviewAppAccess,
  onPreferExternalBrowser,
  onOpenGitHostSettings,
  onOpenLinkSettings,
}: {
  provider?: GitHostKind;
  isAssociated?: boolean;
  githubUrl: string;
  error: string | null;
  isRefreshing: boolean;
  onRetry?: () => void | Promise<unknown>;
  /** Opens the GitHub App install page — the same destination the checks-permission grant uses. */
  onReviewAppAccess?: () => void;
  onPreferExternalBrowser?: () => void;
  onOpenGitHostSettings?: () => void;
  onOpenLinkSettings?: () => void;
}) {
  const { t } = useTranslation();
  const presentation = getGitHostPresentation(provider);
  const BrandIcon = presentation.BrandIcon;
  const isGitLab = provider === 'gitlab';
  const [retrying, setRetrying] = useState(false);
  const [copiedGhCommand, setCopiedGhCommand] = useState(false);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
      }
    };
  }, []);
  const handleCopyGhLogin = useCallback(() => {
    try {
      const clipboard = globalThis.navigator?.clipboard;
      if (clipboard?.writeText) {
        void clipboard.writeText('gh auth login').catch(() => {});
      }
    } catch {
      // Clipboard unavailable (e.g. non-secure context or test harness).
    }
    setCopiedGhCommand(true);
    if (copyResetTimerRef.current !== null) {
      clearTimeout(copyResetTimerRef.current);
    }
    copyResetTimerRef.current = setTimeout(() => {
      copyResetTimerRef.current = null;
      setCopiedGhCommand(false);
    }, 1800);
  }, []);
  const retry = useCallback(() => {
    if (!onRetry) return;
    setRetrying(true);
    // `onRetry` settles when the reload — slices, or the identity-resolution
    // mutation — settles. A still-failing load re-arms the button against the
    // unchanged error; a recovered load unmounts this panel.
    let outcome: unknown;
    try {
      outcome = onRetry();
    } catch {
      setRetrying(false);
      return;
    }
    void Promise.resolve(outcome).then(
      () => setRetrying(false),
      () => setRetrying(false)
    );
  }, [onRetry]);
  const pending = retrying || isRefreshing;
  const errorText = error !== null && error.trim() !== '' ? error : null;
  // GitHub answers "you can't see that" with a 404, so a not-found detail load
  // may be an app-access problem — hedged hint, never a claim.
  const likelyNotFound = !isGitLab && errorText !== null && /\b404\b/.test(errorText);
  const showIntegrationStep = Boolean(onOpenGitHostSettings);
  const showGhCliStep = !isGitLab;
  const showLinkPreferenceStep = Boolean(onPreferExternalBrowser || onOpenLinkSettings);
  const showRecoveryGuide = showIntegrationStep || showGhCliStep || showLinkPreferenceStep;
  let recoveryItemIndex = 0;

  return (
    <div data-pr-unavailable="" role="status" {...stylex.props(styles.unavailableStack)}>
      <section {...stylex.props(styles.notice, styles.noticeDanger)}>
        <AlertCircle aria-hidden {...stylex.props(styles.mark, styles.danger)} />
        <div {...stylex.props(styles.noticeBody)}>
          <p {...stylex.props(styles.noticeTitle, styles.noticeTitleDanger)}>
            {isGitLab
              ? t('sessions.prTab.loadErrorGitLab', 'Failed to load merge request')
              : t('sessions.prTab.loadError', 'Failed to load pull request')}
          </p>
          <p {...stylex.props(styles.noticeText)}>
            {isGitLab
              ? isAssociated
                ? t(
                    'sessions.prTab.foundBodyGitLab',
                    'A merge request was found for this branch — Lody can’t show its details right now. You can still view it on GitLab.'
                  )
                : t(
                    'sessions.prTab.unavailableBodyGitLab',
                    'Lody can’t show this merge request’s details right now. You can still view it on GitLab.'
                  )
              : isAssociated
                ? t(
                    'sessions.prTab.foundBody',
                    'A pull request was found for this branch — Lody can’t show its details right now. You can still view it on GitHub.'
                  )
                : t(
                    'sessions.prTab.unavailableBody',
                    'Lody can’t show this pull request’s details right now. You can still view it on GitHub.'
                  )}
          </p>
          {errorText !== null && <p {...stylex.props(styles.noticeDetail)}>{errorText}</p>}
          {likelyNotFound && (
            <p {...stylex.props(styles.noticeDetail)}>
              {t(
                'sessions.prTab.notFoundHint',
                'A 404 can also mean the Lody GitHub App can’t access this repository.'
              )}
              {onReviewAppAccess && (
                <>
                  {' '}
                  <button
                    type="button"
                    onClick={onReviewAppAccess}
                    {...stylex.props(styles.textLink)}
                  >
                    {t('sessions.prTab.reviewAppAccess', 'Review app access')}
                  </button>
                </>
              )}
            </p>
          )}
          <div {...stylex.props(styles.noticeActionRow)}>
            <Button
              render={<a href={githubUrl} target="_blank" rel="noreferrer" />}
              variant="secondary"
              size="mini"
            >
              <BrandIcon aria-hidden {...stylex.props(styles.glyph14)} />
              {t(presentation.openExternalLabelKey, presentation.openExternalLabelFallback)}
            </Button>
            {onRetry && (
              <Button type="button" size="mini" variant="ghost" onClick={retry} disabled={pending}>
                {pending && <Spinner {...stylex.props(styles.glyph14)} />}
                {t('sessions.prTab.retry', 'Retry')}
              </Button>
            )}
          </div>
        </div>
      </section>

      {showRecoveryGuide && (
        <section data-pr-recovery-guide="" {...stylex.props(styles.recoveryCard)}>
          <p {...stylex.props(styles.recoveryTitle)}>
            {t('sessions.prTab.recovery.title', 'Ways to avoid this error')}
          </p>
          <ul {...stylex.props(styles.recoveryList)}>
            {showIntegrationStep && onOpenGitHostSettings && (
              <li
                {...stylex.props(
                  styles.recoveryItem,
                  recoveryItemIndex++ === 0 && styles.recoveryItemFirst
                )}
              >
                <div {...stylex.props(styles.recoveryItemHeader)}>
                  <BrandIcon aria-hidden {...stylex.props(styles.recoveryItemIcon)} />
                  <span>
                    {isGitLab
                      ? t(
                          'sessions.prTab.recovery.gitlabIntegrationTitle',
                          'Check GitLab integration'
                        )
                      : t(
                          'sessions.prTab.recovery.githubIntegrationTitle',
                          'Connect GitHub integration'
                        )}
                  </span>
                </div>
                <p {...stylex.props(styles.recoveryItemDesc)}>
                  {isGitLab
                    ? t(
                        'sessions.prTab.recovery.gitlabIntegrationDesc',
                        'Verify your GitLab host and access token in Settings → Integrations.'
                      )
                    : t(
                        'sessions.prTab.recovery.githubIntegrationDesc',
                        'Link repositories or authorize GitHub in Settings → Integrations for full PR access and higher API limits.'
                      )}
                </p>
                <div {...stylex.props(styles.recoveryItemActions)}>
                  <Button
                    type="button"
                    size="mini"
                    variant="secondary"
                    onClick={onOpenGitHostSettings}
                  >
                    <Settings aria-hidden {...stylex.props(styles.glyph14)} />
                    {isGitLab
                      ? t('sessions.prTab.recovery.openGitLabSettings', 'GitLab settings')
                      : t('sessions.prTab.recovery.openGitHubSettings', 'GitHub settings')}
                  </Button>
                </div>
              </li>
            )}

            {showGhCliStep && (
              <li
                {...stylex.props(
                  styles.recoveryItem,
                  recoveryItemIndex++ === 0 && styles.recoveryItemFirst
                )}
              >
                <div {...stylex.props(styles.recoveryItemHeader)}>
                  <Terminal aria-hidden {...stylex.props(styles.recoveryItemIcon)} />
                  <span>
                    {t('sessions.prTab.recovery.ghCliTitle', 'Sign in with GitHub CLI (gh)')}
                  </span>
                </div>
                <p {...stylex.props(styles.recoveryItemDesc)}>
                  {t(
                    'sessions.prTab.recovery.ghCliDesc',
                    'Run gh auth login on your machine so Lody can read PRs via your local GitHub session (5,000 requests/hour, including repos you can view), then click Retry.'
                  )}
                </p>
                <div {...stylex.props(styles.recoveryItemActions)}>
                  <button
                    type="button"
                    onClick={handleCopyGhLogin}
                    aria-label={t('sessions.prTab.recovery.copyGhLogin', 'Copy gh auth login')}
                    {...stylex.props(styles.recoveryCodeButton)}
                  >
                    <span>gh auth login</span>
                    {copiedGhCommand ? (
                      <Check aria-hidden {...stylex.props(styles.glyph14)} />
                    ) : (
                      <Copy aria-hidden {...stylex.props(styles.glyph14)} />
                    )}
                  </button>
                  {copiedGhCommand && (
                    <span {...stylex.props(styles.recoveryCopiedHint)}>
                      {t('sessions.prTab.recovery.copied', 'Copied')}
                    </span>
                  )}
                </div>
              </li>
            )}

            {showLinkPreferenceStep && (
              <li
                {...stylex.props(
                  styles.recoveryItem,
                  recoveryItemIndex++ === 0 && styles.recoveryItemFirst
                )}
              >
                <div {...stylex.props(styles.recoveryItemHeader)}>
                  <ExternalLink aria-hidden {...stylex.props(styles.recoveryItemIcon)} />
                  <span>
                    {t(
                      'sessions.prTab.recovery.linkDestinationTitle',
                      'Open PR links in your browser'
                    )}
                  </span>
                </div>
                <p {...stylex.props(styles.recoveryItemDesc)}>
                  {t(
                    'sessions.prTab.recovery.linkDestinationDesc',
                    'Switch the default PR link destination to your system browser, or adjust it anytime in Settings → General.'
                  )}
                </p>
                <div {...stylex.props(styles.recoveryItemActions)}>
                  {onPreferExternalBrowser && (
                    <Button
                      type="button"
                      size="mini"
                      variant="secondary"
                      onClick={onPreferExternalBrowser}
                    >
                      {t('sessions.prTab.alwaysOpenInBrowser', 'Always open in browser')}
                    </Button>
                  )}
                  {onOpenLinkSettings && (
                    <Button type="button" size="mini" variant="ghost" onClick={onOpenLinkSettings}>
                      <Settings aria-hidden {...stylex.props(styles.glyph14)} />
                      {t('sessions.prTab.recovery.openLinkSettings', 'Link settings')}
                    </Button>
                  )}
                </div>
              </li>
            )}
          </ul>
        </section>
      )}
    </div>
  );
}

function PrStackLink({
  href,
  isCurrent,
  ariaLabel,
  children,
}: {
  href: string;
  isCurrent: boolean;
  ariaLabel: string;
  children: React.ReactNode;
}) {
  const prHandler = usePrLinkInterceptor(href);
  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (event.button !== 0) return;
      if (!prHandler) return;
      event.preventDefault();
      prHandler();
    },
    [prHandler]
  );
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-current={isCurrent ? 'page' : undefined}
      aria-label={ariaLabel}
      onClick={handleClick}
      {...stylex.props(styles.stackLink, isCurrent && styles.stackCurrent)}
    >
      {children}
    </a>
  );
}

export const PrTabView = memo(function PrTabView({
  provider = 'github',
  baseUrl,
  repoFullName,
  prNumber,
  initialTab = 'summary',
  state,
  data,
  error,
  isRefreshing,
  isPostingComment,
  checksPermissionError,
  leadingSlot,
  headerActionsSlot,
  windowTopChrome = false,
  macOSTitlebarInset = false,
  mergeMethod,
  isMerging,
  isUpdatingMergeQueue,
  isUpdatingState,
  isMarkingReady,
  isDeletingBranch,
  approvedByViewer,
  approvalsCount,
  isUpdatingApproval,
  branchExists,
  isAssociated = true,
  onPreferExternalBrowser,
  onOpenGitHostSettings,
  onOpenLinkSettings,
  onRefresh,
  onPostComment,
  onReplyThread,
  onResolveThread,
  onToggleApproval,
  onGrantChecksPermission,
  onSelectMergeMethod,
  onMerge,
  onEnableAutoMerge,
  onDisableAutoMerge,
  onDequeuePullRequest,
  onSetState,
  onMarkReadyForReview,
  onDeleteBranch,
  onResolveConflicts,
  isResolvingConflicts,
  embedded = false,
  className,
}: PrTabViewProps) {
  const { t } = useTranslation();
  const rawWindowDragStyle = useWindowDragRegionStyle();
  const rawWindowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const rawWindowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle();
  const rawMacTrafficLightRowPadStyle = useMacTrafficLightRowPadStyle({
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });
  const headerDragStyle = windowTopChrome ? rawWindowDragStyle : undefined;
  const headerWindowsCaptionPadStyle = windowTopChrome ? rawWindowsCaptionPadStyle : undefined;
  const headerWindowsCaptionRowPadStyle = windowTopChrome
    ? rawWindowsCaptionRowPadStyle
    : undefined;
  const headerMacTrafficLightRowPadStyle = windowTopChrome
    ? rawMacTrafficLightRowPadStyle
    : undefined;
  const dragExemptClassName = headerDragStyle ? WINDOW_DRAG_EXEMPT_CLASS : undefined;
  const presentation = getGitHostPresentation(provider);
  const BrandIcon = presentation.BrandIcon;
  const openExternalLabel = t(
    presentation.openExternalLabelKey,
    presentation.openExternalLabelFallback
  );
  const [activeTab, setActiveTab] = useState<'summary' | 'changes'>(initialTab);
  // Held here, not in the composer: a failed reload unmounts the composer,
  // and the draft must come back with the next ready state, not be lost.
  const [commentDraft, setCommentDraft] = useState('');
  useEffect(() => {
    setCommentDraft('');
  }, [baseUrl, prNumber, provider, repoFullName]);
  const pr = data?.pullRequest;
  const changes = data?.changes;
  const changesAvailable = changes != null;
  useEffect(() => {
    setActiveTab(initialTab === 'changes' && changesAvailable ? 'changes' : 'summary');
  }, [baseUrl, changesAvailable, initialTab, prNumber, provider, repoFullName]);
  const conversation = data
    ? buildConversation(data.issueComments, data.reviewThreads, data.reviews)
    : [];
  const fallbackUrl = formatPullRequestUrl(
    provider === 'gitlab'
      ? {
          provider: 'gitlab',
          baseUrl: baseUrl ?? DEFAULT_GITLAB_BASE_URL,
          repoFullName,
          number: prNumber,
        }
      : {
          provider: 'github',
          repoFullName,
          number: prNumber,
        }
  );
  const badgeMeta: PullRequestBadgeMeta = pr
    ? prToBadgeMeta(pr)
    : {
        url: fallbackUrl,
        status: 'open',
      };

  const primaryAction =
    pr != null ? (
      <PrPrimaryAction
        provider={provider}
        pr={pr}
        checks={checksPermissionError ? null : (data?.checkRuns ?? null)}
        mergeMethod={mergeMethod}
        isMerging={isMerging}
        isUpdatingMergeQueue={isUpdatingMergeQueue}
        isUpdatingState={isUpdatingState}
        isMarkingReady={isMarkingReady}
        isDeletingBranch={isDeletingBranch}
        branchExists={branchExists}
        onMerge={onMerge}
        onEnableAutoMerge={onEnableAutoMerge}
        onDisableAutoMerge={onDisableAutoMerge}
        onDequeuePullRequest={onDequeuePullRequest}
        onSelectMergeMethod={onSelectMergeMethod}
        onSetState={onSetState}
        onMarkReadyForReview={onMarkReadyForReview}
        onDeleteBranch={onDeleteBranch}
        onResolveConflicts={onResolveConflicts}
        isResolvingConflicts={isResolvingConflicts}
        menuContentClassName={embedded ? 'lody-app-preview-portal-dark' : undefined}
      />
    ) : null;

  const statsScopeKey = `${provider}|${repoFullName}|${pr?.number ?? prNumber}|${pr?.headSha ?? ''}`;
  const [cachedAllStats, setCachedAllStats] = useState<{
    key: string;
    stats: PrLineStats;
  } | null>(null);
  const changesState = changes?.state;
  const changesSelectionType = changes?.selection.type;
  const changesFiles = changes?.files;

  useEffect(() => {
    if (provider !== 'gitlab' || changesState !== 'ready' || changesSelectionType !== 'all') return;
    if (!changesFiles) return;
    const stats = sumPrFileStats(changesFiles);
    setCachedAllStats((prev) =>
      prev &&
      prev.key === statsScopeKey &&
      prev.stats.additions === stats.additions &&
      prev.stats.deletions === stats.deletions
        ? prev
        : { key: statsScopeKey, stats }
    );
  }, [provider, statsScopeKey, changesState, changesSelectionType, changesFiles]);

  const scopedCachedAllStats = cachedAllStats?.key === statsScopeKey ? cachedAllStats.stats : null;
  const lineStats = useMemo(
    () =>
      resolvePrLineStats({
        provider,
        pr,
        changes:
          changesState && changesSelectionType && changesFiles
            ? { state: changesState, selectionType: changesSelectionType, files: changesFiles }
            : null,
        cachedAllChangesStats: scopedCachedAllStats,
      }),
    [provider, pr, changesState, changesSelectionType, changesFiles, scopedCachedAllStats]
  );

  const summaryBody = (
    <div {...stylex.props(styles.gutter, embedded && styles.gutterEmbedded)}>
      <div {...stylex.props(styles.column, styles.body, embedded && styles.bodyEmbedded)}>
        {state === 'loading' && !pr && <PrBodySkeleton />}

        {state === 'error' && !pr && (
          <PrDetailsUnavailable
            provider={provider}
            isAssociated={isAssociated}
            githubUrl={badgeMeta.url}
            error={error ?? null}
            isRefreshing={Boolean(isRefreshing)}
            onRetry={onRefresh}
            // Same destination the checks-permission grant uses: the GitHub
            // App install page is where repo access gets fixed.
            onReviewAppAccess={provider === 'gitlab' ? undefined : onGrantChecksPermission}
            onPreferExternalBrowser={onPreferExternalBrowser}
            onOpenGitHostSettings={onOpenGitHostSettings}
            onOpenLinkSettings={onOpenLinkSettings}
          />
        )}

        {pr && (
          <>
            <section
              {...stylex.props(styles.titleSection, embedded && styles.titleSectionEmbedded)}
            >
              <h2 {...stylex.props(styles.title, embedded && styles.titleEmbedded)}>{pr.title}</h2>
              <PrStateLine pr={pr} provider={provider} />
              <PrMetaLine pr={pr} lineStats={lineStats} />
              {pr.stack && (
                <section
                  aria-label={t('sessions.prTab.stack', 'Pull request stack')}
                  {...stylex.props(styles.card, styles.stackCard)}
                >
                  <div {...stylex.props(styles.stackHeader)}>
                    <Layers2 {...stylex.props(styles.glyph14)} aria-hidden />
                    <span {...stylex.props(styles.stackHeaderTitle)}>
                      {t('sessions.prTab.stack', 'Pull request stack')}
                    </span>
                    <span {...stylex.props(styles.stackPosition)}>
                      {pr.stack.position} / {pr.stack.size}
                    </span>
                  </div>
                  {pr.stack.pullRequests ? (
                    <ol {...stylex.props(styles.stackList)}>
                      {[...pr.stack.pullRequests].reverse().map((entry) => {
                        const status = entry.merged
                          ? 'merged'
                          : entry.state === 'closed'
                            ? 'closed'
                            : entry.draft
                              ? 'draft'
                              : 'open';
                        const meta = getGitHostPresentation(provider).getStatusVisual(status);
                        const Icon = meta.icon;
                        const statusStyle = {
                          open: styles.stackOpen,
                          merged: styles.stackMerged,
                          closed: styles.stackClosed,
                          draft: styles.stackDraft,
                        }[status];
                        const statusLabel = t(meta.labelKey, meta.labelFallback);
                        return (
                          <li key={entry.number} {...stylex.props(styles.stackRow)}>
                            <PrStackLink
                              href={`https://github.com/${repoFullName}/pull/${entry.number}`}
                              isCurrent={entry.number === pr.number}
                              ariaLabel={`${statusLabel}: ${entry.title} #${entry.number}`}
                            >
                              <Icon
                                {...stylex.props(styles.stackIcon, statusStyle)}
                                strokeWidth={2}
                                aria-hidden
                              />
                              <span {...stylex.props(styles.stackTitle)}>
                                {entry.title}
                                <span {...stylex.props(styles.stackNumber)}>#{entry.number}</span>
                              </span>
                            </PrStackLink>
                          </li>
                        );
                      })}
                    </ol>
                  ) : (
                    <p {...stylex.props(styles.stackMeta)}>
                      {t(
                        'sessions.prTab.stackUnavailable',
                        'Stack details are unavailable. Open this pull request on GitHub to see the full stack.'
                      )}
                    </p>
                  )}
                  <div {...stylex.props(styles.stackFooter)}>
                    <GitMerge {...stylex.props(styles.glyph14)} aria-hidden />
                    <span>
                      {t('sessions.prTab.stackBase', 'Base: {{branch}}', {
                        branch: pr.stack.baseRef,
                      })}
                    </span>
                  </div>
                  {!pr.merged && pr.state === 'open' && (
                    <div {...stylex.props(styles.stackMeta)}>
                      {t('sessions.prTab.stackMergeOnGithub', 'Merge this stack on GitHub.')}
                    </div>
                  )}
                </section>
              )}
              {pr.body ? (
                embedded ? (
                  <div {...stylex.props(styles.description, styles.descriptionEmbedded)}>
                    <SessionCommentMarkdown body={pr.body} allowHtml />
                  </div>
                ) : (
                  <PrDescription body={pr.body} />
                )
              ) : (
                <p {...stylex.props(styles.noDescription)}>
                  {t('sessions.prTab.noDescription', 'No description provided.')}
                </p>
              )}
            </section>

            {provider !== 'gitlab' && checksPermissionError && (
              <ChecksPermissionNotice onGrantChecksPermission={onGrantChecksPermission} />
            )}

            <MergeCard
              key={`${repoFullName}#${pr.number}`}
              pr={pr}
              checks={checksPermissionError ? null : (data?.checkRuns ?? null)}
              mergeQueueChecks={checksPermissionError ? null : (data?.mergeQueueCheckRuns ?? null)}
              provider={provider}
            />

            <section
              {...stylex.props(styles.sectionStack, embedded && styles.sectionStackEmbedded)}
            >
              {conversation.length > 0 && (
                <ul {...stylex.props(styles.list, styles.card)}>
                  {conversation.map((item, index) => {
                    const row = stylex.props(index > 0 && styles.ruled);
                    if (item.kind === 'issue') {
                      return (
                        <li key={`issue-${item.comment.id}`} {...row}>
                          <IssueCommentItem comment={item.comment} provider={provider} />
                        </li>
                      );
                    }
                    if (item.kind === 'review-thread') {
                      const canReplyThread = Boolean(onReplyThread && item.thread.discussionId);
                      const canResolveThread = Boolean(
                        onResolveThread && item.thread.discussionId && item.thread.resolvable
                      );
                      return (
                        <li key={`thread-${item.thread.id}`} {...row}>
                          <div {...stylex.props(styles.orphanThread)}>
                            <GitHubCommentThread
                              thread={item.thread}
                              surface="inset"
                              showAnchor
                              provider={provider}
                              onReply={
                                canReplyThread && onReplyThread
                                  ? ({ body }) => onReplyThread({ thread: item.thread, body })
                                  : undefined
                              }
                              onResolve={
                                canResolveThread && onResolveThread
                                  ? (resolved) => onResolveThread({ thread: item.thread, resolved })
                                  : undefined
                              }
                            />
                          </div>
                        </li>
                      );
                    }
                    return (
                      <li key={`review-${item.review.id}`} {...row}>
                        <ReviewSubmissionItem
                          review={item.review}
                          threads={item.threads}
                          provider={provider}
                        />
                      </li>
                    );
                  })}
                </ul>
              )}
              {embedded && onPostComment && (
                <Composer
                  value={commentDraft}
                  onValueChange={setCommentDraft}
                  isPending={Boolean(isPostingComment)}
                  onSubmit={(commentBody) => onPostComment(commentBody)}
                />
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );

  const changesBody = changes ? (
    <div {...stylex.props(styles.gutter, embedded && styles.gutterEmbedded)}>
      <div {...stylex.props(styles.column, styles.body, embedded && styles.bodyEmbedded)}>
        <PrChangesView
          key={statsScopeKey}
          state={changes.state}
          commits={changes.commits}
          files={changes.files}
          selection={changes.selection}
          onSelectionChange={changes.onSelectionChange}
          contentByPath={changes.contentByPath}
          onLoadFile={changes.loadFile}
          onRefresh={() => void changes.refresh()}
          error={changes.error}
          historical={Boolean(changes.range?.historical)}
        />
      </div>
    </div>
  ) : null;

  const safeEnvironments = useMemo(
    () => (data?.environments ?? []).filter((env) => isSafeHttpUrl(env.url)),
    [data?.environments]
  );

  const body = (
    <Tabs.Root
      value={activeTab}
      onValueChange={(value: string) => setActiveTab(value as 'summary' | 'changes')}
      orientation="horizontal"
    >
      <div {...stylex.props(styles.gutter)}>
        <div {...stylex.props(styles.column, styles.tabRow)} data-pr-tab-row="">
          <Tabs.List size="small">
            <Tabs.Tab value="summary">{t('sessions.prTab.summary', 'Summary')}</Tabs.Tab>
            <Tabs.Tab value="changes" disabled={!changes}>
              {t('sessions.prTab.changes', 'Changes')}
              {lineStats && (
                <>
                  {' '}
                  <span {...stylex.props(styles.additions)}>+{lineStats.additions}</span>{' '}
                  <span {...stylex.props(styles.deletions)}>−{lineStats.deletions}</span>
                </>
              )}
            </Tabs.Tab>
          </Tabs.List>
          {safeEnvironments.length > 0 && (
            <div {...stylex.props(styles.tabRowActions)}>
              <EnvironmentAction
                environments={safeEnvironments}
                menuContentClassName={embedded ? 'lody-app-preview-portal-dark' : undefined}
              />
            </div>
          )}
        </div>
      </div>
      <Tabs.Panel value="summary">{summaryBody}</Tabs.Panel>
      {changesBody && <Tabs.Panel value="changes">{changesBody}</Tabs.Panel>}
    </Tabs.Root>
  );

  return (
    <div {...withClassName(stylex.props(styles.root), className)}>
      {embedded ? (
        /* Landing: slim bar — badge + next step only (no github chrome). */
        <div {...stylex.props(styles.embeddedBar)}>
          <div {...stylex.props(styles.embeddedLead)}>
            <PullRequestBadge pr={badgeMeta} size="sm" />
            <span {...stylex.props(styles.embeddedRepo)}>{repoFullName}</span>
          </div>
          <div {...stylex.props(styles.shrink)}>{primaryAction}</div>
        </div>
      ) : (
        <header
          {...stylex.props(
            styles.header,
            windowTopChrome || macOSTitlebarInset ? styles.headerGutterPhysical : styles.gutter,
            macOSTitlebarInset && styles.headerBesideTrafficLights,
            headerDragStyle,
            headerWindowsCaptionPadStyle,
            headerWindowsCaptionRowPadStyle,
            headerMacTrafficLightRowPadStyle
          )}
        >
          <div {...stylex.props(styles.column, styles.headerRow)}>
            {leadingSlot ? (
              dragExemptClassName ? (
                <span
                  className={cn(stylex.props(styles.dragExemptWrap).className, dragExemptClassName)}
                >
                  {leadingSlot}
                </span>
              ) : (
                leadingSlot
              )
            ) : null}
            <span {...stylex.props(styles.crumbs)}>
              <span {...stylex.props(styles.repoName)} title={repoFullName}>
                {repoFullName}
              </span>
              <span aria-hidden {...stylex.props(styles.crumbSeparator)}>
                /
              </span>
              <span {...stylex.props(styles.crumbNumber)}>
                {presentation.formatNumber(prNumber)}
              </span>
            </span>
            <div className={cn(stylex.props(styles.headerActions).className, dragExemptClassName)}>
              {onRefresh && (
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  icon
                  onClick={() => void onRefresh?.()}
                  aria-label={t('sessions.prTab.refresh', 'Refresh')}
                  title={t('sessions.prTab.refresh', 'Refresh')}
                >
                  <Spinner
                    icon={RefreshCcw}
                    spinning={Boolean(isRefreshing) || state === 'loading'}
                    {...stylex.props(styles.fill)}
                  />
                </Button>
              )}
              {headerActionsSlot}
              <Button
                render={
                  <a
                    href={badgeMeta.url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={openExternalLabel}
                  />
                }
                variant="ghost"
                size="small"
                icon
                title={openExternalLabel}
              >
                <BrandIcon {...stylex.props(styles.fill)} />
              </Button>
              {onToggleApproval && pr && pr.state === 'open' && !pr.merged && (
                <Button
                  type="button"
                  variant={approvedByViewer ? 'secondary' : 'ghost'}
                  size="small"
                  disabled={Boolean(isUpdatingApproval)}
                  onClick={() => void onToggleApproval()}
                >
                  {isUpdatingApproval ? (
                    <Spinner {...stylex.props(styles.glyph14)} />
                  ) : (
                    <CheckCircle2 {...stylex.props(styles.glyph14)} aria-hidden />
                  )}
                  {approvedByViewer
                    ? t('sessions.prTab.approved', 'Approved')
                    : t('sessions.prTab.approve', 'Approve')}
                  {(approvalsCount ?? 0) > 0 ? ` (${approvalsCount})` : ''}
                </Button>
              )}
              {primaryAction}
            </div>
          </div>
        </header>
      )}

      <ScrollArea
        data-pr-content-scroll-area=""
        {...stylex.props(
          styles.scroll,
          !embedded && onPostComment && pr && activeTab === 'summary' && styles.scrollUnderComposer
        )}
      >
        {body}
      </ScrollArea>

      {/* The composer needs a loaded PR: without one the comment has no
          confirmed target and posting would silently drop the draft. */}
      {!embedded && onPostComment && pr && activeTab === 'summary' && (
        <div data-pr-comment-composer="" {...stylex.props(styles.composerDock, styles.gutter)}>
          <div {...stylex.props(styles.column)}>
            <Composer
              value={commentDraft}
              onValueChange={setCommentDraft}
              isPending={Boolean(isPostingComment)}
              onSubmit={(commentBody) => onPostComment(commentBody)}
            />
          </div>
        </div>
      )}
    </div>
  );
});
