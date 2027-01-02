import * as stylex from '@stylexjs/stylex';
import {
  DEFAULT_BOT_NAME,
  isGenericInboxSettleAllowed,
  parsePermissionSubjectRef,
  parseSecretSubjectRef,
  resolveBotBoardFolderProjection,
  sortBotInboxCards,
  type BotId,
  type BotInboxAttachment,
  type BotInboxCardDoc,
  type GitHubMergeMethod,
  type MachineId,
  type SessionId,
  type SessionPullRequestView,
  type WorkspaceId,
} from '@lody/shared';
import { Dialog } from '@lody/ui/dialog';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { AnimatePresence, motion, type Transition } from 'framer-motion';
import { atom, useAtom, useAtomValue } from 'jotai';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Clock,
  ExternalLink,
  FileText,
  Folder,
  GitPullRequest,
  Info,
  KeyRound,
  MessageSquare,
  Monitor,
  MoreHorizontal,
  RotateCcw,
  Smartphone,
  Star,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@lody/views/lib/cn';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { parseGitHubReferenceUrl } from '@/components/ai-gui/github-reference-link';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import { useBotInboxCards } from '@/hooks/use-bot-inbox-cards';
import { useWorkspaceBotBoards, useWorkspaceBotTickets } from '@/hooks/use-workspace-bots-catalog';
import { useGitHubPrDetails } from '@/hooks/use-github-pr-details';
import { sendBotInboxAction } from '@/lib/bot-inbox-client';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { openExternalUrl } from '@/lib/native-browser';
import { Menu } from '@/ui/menu';
import { WINDOW_DRAG_EXEMPT_CLASS, WindowDragStrip } from '@/ui/window-drag-region';
import { BotAttachmentList } from './bot-attachment-list';
import { useSendBotCollabAction } from './bot-collab-actions';

const OTHER_CHOICE_KEY = '__other_reply_in_chat__';
const MONO_FONT =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';
const ATTENTION_DOT = `color-mix(in oklab, ${colors.warning}, ${colors.destructive} 25%)`;
const DANGER_BG = `color-mix(in oklab, transparent, ${colors.destructive} 10%)`;

/** Calibrated DevinBot motion tokens (`@melo/design-system/src/lib/springs`). */
const EASE_OUT_250: [number, number, number, number] = [0.22, 1, 0.36, 1];
const SPRING_FAST: Transition = { type: 'tween', duration: 0.18, ease: EASE_OUT_250 };
const SPRING_EXIT_FAST: Transition = { type: 'tween', duration: 0.16, ease: EASE_OUT_250 };
const SPRING_MODERATE: Transition = {
  type: 'spring',
  stiffness: 340,
  damping: 32,
  mass: 0.85,
};

type DeckBucket = 'active' | 'held' | 'snoozed' | 'resolved';

const startOfLocalTodayMs = (): number => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

const isSafeHttpUrl = (value: string | undefined): value is string => {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
};

const shortSha = (sha: string): string => sha.trim().slice(0, 8);

const formatRelative = (timestamp: number, justNowLabel: string): string => {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return justNowLabel;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
};

const parsePrRepoAndNumber = (prUrl: string): { repoSlug?: string; numberLabel?: string } => {
  try {
    const parsed = new URL(prUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const repoSlug = `${parts[0]}/${parts[1]}`;
      if (parts.length >= 4 && parts[2] === 'pull' && parts[3]) {
        return { repoSlug, numberLabel: `#${parts[3]}` };
      }
      return { repoSlug };
    }
  } catch {
    // Ignore non-URL refs
  }
  return {};
};

const snoozeUntil = (preset: 'hour' | 'tomorrow' | 'monday'): number => {
  const now = Date.now();
  if (preset === 'hour') return now + 60 * 60_000;
  const date = new Date(now);
  date.setHours(9, 0, 0, 0);
  if (preset === 'tomorrow') {
    date.setDate(date.getDate() + 1);
    return date.getTime();
  }
  const delta = (8 - date.getDay()) % 7 || 7;
  date.setDate(date.getDate() + delta);
  return date.getTime();
};

const styles = stylex.create({
  headerIdentity: {
    pointerEvents: 'none',
    position: 'absolute',
    insetInline: 0,
    top: 0,
    zIndex: 26,
    display: 'grid',
    gridTemplateColumns: '1fr auto 1fr',
    alignItems: 'start',
    paddingTop: 10,
    paddingInline: space[3],
  },
  headerSide: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    height: 52,
  },
  headerSideLeft: {
    justifyContent: 'flex-start',
  },
  headerSideRight: {
    justifyContent: 'flex-end',
  },
  headerSideInteractive: {
    pointerEvents: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  headerCenter: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
  },
  dragStrip: {
    zIndex: 25,
    height: 52,
  },
  avatarBtn: {
    pointerEvents: 'auto',
    position: 'relative',
    zIndex: 2,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 56,
    height: 56,
    padding: 0,
    borderWidth: 0,
    borderRadius: 16,
    cornerShape: corner.shape,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    outlineStyle: 'none',
    transitionProperty: 'transform',
    transitionDuration: '200ms',
    transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
    transform: {
      default: 'scale(1)',
      ':hover': 'scale(1.08)',
    },
  },
  avatarImg: {
    width: 52,
    height: 52,
    borderRadius: 16,
    cornerShape: corner.shape,
    objectFit: 'cover',
    boxShadow: shadow.medium,
  },
  scrim: {
    position: 'absolute',
    inset: 0,
    zIndex: 22,
    backgroundColor: 'transparent',
  },
  identityPill: {
    pointerEvents: 'auto',
    position: 'relative',
    zIndex: 3,
    marginTop: -6,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    maxWidth: 260,
    paddingBlock: 5,
    paddingInline: 14,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 16,
    cornerShape: corner.shape,
    backgroundColor: {
      default: colors.elevatedBackground,
      ':hover': colors.secondaryBackground,
    },
    boxShadow: shadow.raised,
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'center',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    transitionProperty: 'background-color',
    transitionDuration: '140ms',
  },
  pillName: {
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
  },
  pillAttention: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    color: colors.warning,
    fontVariantNumeric: 'tabular-nums',
  },
  pillDot: {
    width: 6,
    height: 6,
    borderRadius: radius.full,
    backgroundColor: ATTENTION_DOT,
    flexShrink: 0,
  },
  pillMuted: {
    color: colors.tertiaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
  },
  deckWrap: {
    pointerEvents: 'none',
    position: 'absolute',
    insetInline: space[3],
    top: 72,
    zIndex: 27,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
  },
  card: {
    pointerEvents: 'auto',
    transformOrigin: 'top center',
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    maxWidth: 520,
    maxHeight: '100%',
    overflow: 'hidden',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 24,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.large,
    color: colors.label,
  },
  cardPeeking: {
    pointerEvents: 'none',
  },
  header: {
    flexShrink: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingTop: 14,
    paddingBottom: 4,
    paddingInlineStart: 20,
    paddingInlineEnd: 14,
  },
  headerLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  bucketTitle: {
    fontWeight: 600,
    color: colors.label,
  },
  bucketCount: {
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  folderFilterBtn: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    marginLeft: 4,
    paddingBlock: 3,
    paddingInline: 8,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
    },
    fontFamily: 'inherit',
    fontSize: 13,
    lineHeight: '18px',
    cursor: 'pointer',
    maxWidth: 160,
  },
  folderFilterLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  headerRight: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  headerIconBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 28,
    height: 28,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    cursor: 'pointer',
    ':disabled': {
      opacity: 0.35,
      cursor: 'default',
    },
  },
  body: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    paddingTop: 4,
    paddingBottom: 10,
    paddingInline: 18,
  },
  titleBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
  },
  title: {
    margin: 0,
    fontSize: 18,
    lineHeight: '24px',
    fontWeight: 600,
    letterSpacing: '-0.015em',
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  metaLine: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  kindLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
  },
  effortBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: 2,
    paddingInline: 6,
    borderRadius: 4,
    backgroundColor: colors.wellBackground,
    color: colors.secondaryLabel,
    fontWeight: 500,
  },
  titleResolved: {
    textDecorationLine: 'line-through',
    textDecorationColor: `color-mix(in oklab, ${colors.label} 55%, transparent)`,
    opacity: 0.72,
  },
  summary: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: 1.5,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  prStatsRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
  },
  statAdd: {
    color: colors.success,
    fontWeight: 500,
  },
  statDel: {
    color: colors.destructive,
    fontWeight: 500,
  },
  ciOk: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    color: colors.success,
    fontWeight: 500,
  },
  ciFail: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    color: colors.destructive,
    fontWeight: 500,
  },
  ciPending: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    color: colors.warning,
    fontWeight: 500,
  },
  conflictBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingBlock: 6,
    paddingInline: 10,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.destructive} 35%, transparent)`,
    borderRadius: 10,
    cornerShape: corner.shape,
    backgroundColor: DANGER_BG,
    color: colors.destructive,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
  },
  conflictBannerLeft: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  conflictBtn: {
    flexShrink: 0,
    height: 24,
    paddingInline: 10,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: { default: colors.elevatedBackground, ':hover': colors.hoverFill },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    fontWeight: 500,
    cursor: 'pointer',
  },
  docOpenRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    width: '100%',
  },
  docOpenBadge: {
    flexShrink: 0,
    fontSize: text.captionSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  docDialog: {
    width: '80vw',
    maxWidth: 1040,
    height: '85vh',
    display: 'flex',
    flexDirection: 'column',
  },
  docDialogBody: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingBlock: space[3],
    paddingInline: space[4],
  },
  retryBtn: {
    marginInlineStart: 'auto',
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: 24,
    paddingInline: 8,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    backgroundColor: { default: colors.elevatedBackground, ':hover': colors.hoverFill },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    fontWeight: 500,
    cursor: 'pointer',
  },
  subjectCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    width: '100%',
    boxSizing: 'border-box',
    paddingBlock: 8,
    paddingInline: 12,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 12,
    cornerShape: corner.shape,
    backgroundColor: {
      default: colors.secondaryBackground,
      ':hover': colors.hoverFill,
    },
    textAlign: 'start',
    fontFamily: 'inherit',
    cursor: 'pointer',
    color: colors.label,
    transitionProperty: 'background-color',
    transitionDuration: '120ms',
  },
  subjectCardTitle: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  subjectCardMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 10,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  subjectPrNum: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    fontWeight: 500,
    color: colors.label,
  },
  monoBox: {
    overflowX: 'auto',
    paddingBlock: 8,
    paddingInline: 12,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 10,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    fontFamily: MONO_FONT,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.label,
  },
  hint: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  monoText: {
    fontFamily: MONO_FONT,
  },
  options: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
  },
  option: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    width: '100%',
    boxSizing: 'border-box',
    paddingBlock: 8,
    paddingInline: 10,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 12,
    cornerShape: corner.shape,
    backgroundColor: {
      default: colors.elevatedBackground,
      ':hover': colors.secondaryBackground,
    },
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    color: colors.label,
    transitionProperty: 'background-color, border-color',
    transitionDuration: '120ms',
    ':disabled': {
      opacity: 0.5,
      cursor: 'default',
    },
  },
  optionSelected: {
    borderColor: colors.label,
    backgroundColor: colors.secondaryBackground,
  },
  optionLeft: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 10,
    minWidth: 0,
    flex: 1,
  },
  letter: {
    flexShrink: 0,
    marginTop: 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 6,
    backgroundColor: colors.wellBackground,
    color: colors.secondaryLabel,
    fontFamily: MONO_FONT,
    fontSize: text.captionSize,
    fontWeight: 500,
    transitionProperty: 'background-color, border-color, color',
    transitionDuration: '120ms',
  },
  letterSelected: {
    borderColor: colors.label,
    backgroundColor: colors.label,
    color: colors.elevatedBackground,
  },
  optionLabel: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
  },
  optionDesc: {
    margin: '2px 0 0',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  recBadge: {
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 2,
    paddingInline: 8,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.wellBackground,
    color: colors.label,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
  },
  otherOption: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    width: '100%',
    boxSizing: 'border-box',
    paddingBlock: 8,
    paddingInline: 12,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 12,
    cornerShape: corner.shape,
    backgroundColor: {
      default: colors.elevatedBackground,
      ':hover': colors.secondaryBackground,
    },
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
  },
  otherOptionLeft: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
  },
  secretFieldWrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: 10,
    paddingInline: 12,
    borderRadius: 12,
    backgroundColor: colors.wellBackground,
  },
  secretHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.captionSize,
    fontWeight: 600,
    fontFamily: MONO_FONT,
    color: colors.label,
  },
  secretInput: {
    width: '100%',
    boxSizing: 'border-box',
    paddingBlock: 8,
    paddingInline: 10,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.background,
    color: colors.label,
    fontFamily: MONO_FONT,
    fontSize: text.footnoteSize,
    outline: 'none',
  },
  secretBox: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    paddingBlock: 10,
    paddingInline: 12,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 12,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
  },
  errorBox: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 8,
    paddingBlock: 8,
    paddingInline: 12,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 10,
    cornerShape: corner.shape,
    backgroundColor: DANGER_BG,
    color: colors.destructive,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
  },
  footer: {
    flexShrink: 0,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 8,
    paddingTop: 10,
    paddingBottom: 12,
    paddingInline: 18,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  splitPill: {
    display: 'inline-flex',
    alignItems: 'center',
    height: 32,
    overflow: 'hidden',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.elevatedBackground,
  },
  splitMain: {
    height: '100%',
    paddingInline: 14,
    borderWidth: 0,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
    ':disabled': {
      opacity: 0.45,
      cursor: 'default',
    },
  },
  splitCaret: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
    paddingInline: 8,
    borderWidth: 0,
    borderInlineStartWidth: 1,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.separator,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  secondaryPill: {
    display: 'inline-flex',
    alignItems: 'center',
    height: 32,
    paddingInline: 14,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: {
      default: colors.secondaryBackground,
      ':hover': colors.hoverFill,
    },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
    ':disabled': {
      opacity: 0.45,
      cursor: 'default',
    },
  },
  primaryPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    height: 32,
    paddingInline: 16,
    borderWidth: 0,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.label,
    color: colors.elevatedBackground,
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
    ':disabled': {
      opacity: 0.45,
      cursor: 'default',
    },
  },
  primarySplitPill: {
    display: 'inline-flex',
    alignItems: 'center',
    height: 32,
    overflow: 'hidden',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.label,
    color: colors.elevatedBackground,
  },
  primarySplitMain: {
    height: '100%',
    paddingInline: 14,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
    ':disabled': {
      opacity: 0.45,
      cursor: 'default',
    },
  },
  primarySplitCaret: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
    paddingInline: 8,
    borderWidth: 0,
    borderInlineStartWidth: 1,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: `color-mix(in oklab, ${colors.elevatedBackground} 22%, transparent)`,
    backgroundColor: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    ':disabled': {
      opacity: 0.45,
      cursor: 'default',
    },
  },
});

function KindMeta({ kind }: { kind: BotInboxCardDoc['kind'] }) {
  const { t } = useTranslation();
  if (kind === 'pr_gate') {
    return (
      <span {...stylex.props(styles.kindLabel)}>
        <GitPullRequest size={13} aria-hidden="true" />
        <span>{t('inbox.bot.kindPr', 'Pull request review')}</span>
      </span>
    );
  }
  if (kind === 'permission') {
    return (
      <span {...stylex.props(styles.kindLabel)}>
        <KeyRound size={13} aria-hidden="true" />
        <span>{t('inbox.bot.kindPermission', 'Permission request')}</span>
      </span>
    );
  }
  if (kind === 'secret') {
    return (
      <span {...stylex.props(styles.kindLabel)}>
        <KeyRound size={13} aria-hidden="true" />
        <span>{t('inbox.bot.kindSecret', 'Secret')}</span>
      </span>
    );
  }
  if (kind === 'fyi') {
    return (
      <span {...stylex.props(styles.kindLabel)}>
        <Info size={13} aria-hidden="true" />
        <span>{t('inbox.bot.kindFyi', 'FYI')}</span>
      </span>
    );
  }
  if (kind === 'decision') {
    return (
      <span {...stylex.props(styles.kindLabel)}>
        <MessageSquare size={13} aria-hidden="true" />
        <span>{t('inbox.bot.kindDecision', 'Decision')}</span>
      </span>
    );
  }
  if (kind === 'approval') {
    return (
      <span {...stylex.props(styles.kindLabel)}>
        <CheckCircle2 size={13} aria-hidden="true" />
        <span>{t('inbox.bot.kindApproval', 'Approval')}</span>
      </span>
    );
  }
  if (kind === 'freeform') {
    return (
      <span {...stylex.props(styles.kindLabel)}>
        <MessageSquare size={13} aria-hidden="true" />
        <span>{t('inbox.bot.kindFreeform', 'Follow-up')}</span>
      </span>
    );
  }
  return (
    <span {...stylex.props(styles.kindLabel)}>
      <ClipboardList size={13} aria-hidden="true" />
      <span>{t('inbox.bot.kindRequest', 'Request')}</span>
    </span>
  );
}

function DeckPrSubjectCard({
  item,
  prUrl,
  workspaceId,
  machineId,
  onOpenPr,
  onFixConflicts,
  onLivePrStatusChange,
}: {
  item: BotInboxCardDoc;
  prUrl: string;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  onOpenPr?: (
    ownerSessionId: SessionId | null,
    pr: Pick<SessionPullRequestView, 'repoFullName' | 'number' | 'url'>
  ) => boolean | void;
  onFixConflicts?: (prUrl: string, title?: string) => void;
  onLivePrStatusChange?: (cardId: string, state: 'open' | 'merged' | 'closed' | 'draft') => void;
}) {
  const { t } = useTranslation();
  const prMeta = useMemo(() => parsePrRepoAndNumber(prUrl), [prUrl]);
  const parsedRef = useMemo(() => parseGitHubReferenceUrl(prUrl), [prUrl]);
  const repoFullName = parsedRef ? `${parsedRef.owner}/${parsedRef.repo}` : null;
  const prNumber = parsedRef?.kind === 'pull' ? parsedRef.number : null;

  const details = useGitHubPrDetails({
    sessionId: item.sourceSessionId as SessionId,
    workspaceId,
    repoFullName,
    prNumber,
    headCommitSha: item.subject?.headSha,
    fallbackMachineId: machineId,
    enabled: Boolean(repoFullName && prNumber !== null),
    visible: true,
  });

  const livePr = details.data?.pullRequest ?? null;
  const checkRuns = details.data?.checkRuns;
  const livePrLifecycle: 'open' | 'merged' | 'closed' | 'draft' | null = livePr
    ? livePr.merged
      ? 'merged'
      : livePr.state === 'closed'
        ? 'closed'
        : livePr.draft
          ? 'draft'
          : 'open'
    : null;
  useEffect(() => {
    if (livePrLifecycle) {
      onLivePrStatusChange?.(item.id, livePrLifecycle);
    }
  }, [item.id, livePrLifecycle, onLivePrStatusChange]);
  const hasConflict =
    livePrLifecycle === 'open' &&
    (livePr?.mergeable === false || livePr?.mergeableState === 'dirty');
  const passedChecks = checkRuns
    ? checkRuns.runs.filter(
        (r) =>
          r.conclusion === 'success' || r.conclusion === 'skipped' || r.conclusion === 'neutral'
      ).length
    : 0;
  const failedChecks = checkRuns
    ? checkRuns.runs.filter(
        (r) =>
          r.conclusion === 'failure' ||
          r.conclusion === 'timed_out' ||
          r.conclusion === 'action_required' ||
          r.conclusion === 'cancelled'
      ).length
    : 0;

  return (
    <>
      <button
        type="button"
        onClick={() => {
          if (onOpenPr && repoFullName && prNumber !== null) {
            const opened = onOpenPr(item.sourceSessionId as SessionId, {
              repoFullName,
              number: prNumber,
              url: prUrl,
            });
            if (opened !== false) return;
          }
          void openExternalUrl(prUrl);
        }}
        {...stylex.props(styles.subjectCard)}
      >
        <span {...stylex.props(styles.subjectCardTitle)}>
          {prMeta.repoSlug || livePr?.title || item.subject?.approvalLabel || item.title}
        </span>
        <span {...stylex.props(styles.subjectCardMeta)}>
          <span {...stylex.props(styles.subjectPrNum)}>
            <GitPullRequest size={13} aria-hidden="true" />
            <span>{prMeta.numberLabel || (livePr ? `#${livePr.number}` : 'PR')}</span>
          </span>
          {livePr?.headSha || item.subject?.headSha ? (
            <span {...stylex.props(styles.monoText)}>
              {shortSha(livePr?.headSha || item.subject!.headSha!)}
            </span>
          ) : null}
          {livePr?.baseRef || item.subject?.base ? (
            <span>{`→ ${livePr?.baseRef || item.subject!.base}`}</span>
          ) : null}
          {livePrLifecycle === 'merged' ? (
            <span {...stylex.props(styles.ciOk)}>
              <CheckCircle2 size={12} aria-hidden="true" />
              <span>{t('inbox.bot.prMerged', 'Merged')}</span>
            </span>
          ) : livePrLifecycle === 'closed' ? (
            <span {...stylex.props(styles.effortBadge)}>{t('inbox.bot.prClosed', 'Closed')}</span>
          ) : livePrLifecycle === 'draft' ? (
            <span {...stylex.props(styles.effortBadge)}>{t('inbox.bot.prDraft', 'Draft')}</span>
          ) : null}
          {!livePr && item.subject?.lineCount !== undefined ? (
            <span>
              {t('inbox.bot.linesCount', '{{count}} lines', {
                count: item.subject.lineCount,
              })}
            </span>
          ) : null}
        </span>
        {livePr || (checkRuns && checkRuns.total > 0) ? (
          <span {...stylex.props(styles.prStatsRow)}>
            {livePr ? (
              <>
                <span {...stylex.props(styles.statAdd)}>{`+${livePr.additions}`}</span>
                <span {...stylex.props(styles.statDel)}>{`-${livePr.deletions}`}</span>
                <span>
                  {t('inbox.bot.filesChanged', '{{count}} files', {
                    count: livePr.changedFiles,
                  })}
                </span>
              </>
            ) : null}
            {checkRuns && checkRuns.total > 0 ? (
              failedChecks > 0 ? (
                <span {...stylex.props(styles.ciFail)}>
                  <AlertCircle size={12} aria-hidden="true" />
                  <span>
                    {t('inbox.bot.checksFailing', '{{failed}} check(s) failing', {
                      failed: failedChecks,
                    })}
                  </span>
                </span>
              ) : checkRuns.status !== 'completed' ? (
                <span {...stylex.props(styles.ciPending)}>
                  <Clock size={12} aria-hidden="true" />
                  <span>{t('inbox.bot.checksRunning', 'Checks running')}</span>
                </span>
              ) : (
                <span {...stylex.props(styles.ciOk)}>
                  <CheckCircle2 size={12} aria-hidden="true" />
                  <span>
                    {t('inbox.bot.checksPassing', '{{passed}}/{{total}} checks passing', {
                      passed: passedChecks,
                      total: checkRuns.total,
                    })}
                  </span>
                </span>
              )
            ) : null}
          </span>
        ) : null}
      </button>
      {hasConflict ? (
        <div role="alert" {...stylex.props(styles.conflictBanner)}>
          <span {...stylex.props(styles.conflictBannerLeft)}>
            <AlertCircle size={13} aria-hidden="true" />
            <span>{t('inbox.bot.mergeConflict', 'Merge conflicts detected')}</span>
          </span>
          {onFixConflicts ? (
            <button
              type="button"
              onClick={() => onFixConflicts(prUrl, livePr?.title || item.title)}
              {...stylex.props(styles.conflictBtn)}
            >
              {t('inbox.bot.fixConflicts', 'Fix conflicts')}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export type BotNeedsYouDeckBucket = DeckBucket;

export function resolveBotInboxCardBucket(
  card: Pick<BotInboxCardDoc, 'status' | 'automaticallyHeld'>
): BotNeedsYouDeckBucket {
  if (card.status === 'active') return 'active';
  if (card.status === 'snoozed') return card.automaticallyHeld ? 'held' : 'snoozed';
  return 'resolved';
}

export type BotNeedsYouDeckSelection = {
  readonly botId: BotId;
  readonly bucket: DeckBucket;
  readonly cardId: string;
};

/** Shared deck selection so sidebar Needs-you rows can focus any card in the floating deck. */
export const botNeedsYouDeckSelectionAtom = atom<BotNeedsYouDeckSelection | null>(null);

export interface BotDeckPreviewTarget {
  readonly sessionId: SessionId;
  readonly previewKind: 'web' | 'ios_simulator';
  readonly url?: string;
  readonly label?: string;
}

/**
 * DevinBot `BotTopHeaderAndInbox` + morphing single-card `NeedsYouDeck`:
 * - Top-center 52px live Bot avatar (`data-bot-header-identity="true"`)
 * - Morphing floating identity pill (`Lody` + amber `N need you`)
 * - Expands from `origin: top center` with calibrated spring + blur into one
 *   focused 24px-radius card (`Needs you 1/N`, `On hold 1/N`, `Snoozed 1/N`)
 * - Supports `Hold Alt` (180ms) peek transparency, `Esc` close, wheel-forwarding
 *   scrim, dynamic `bottomOffset`, and `onExpandedChange` for transcript blur.
 */
export function BotNeedsYouDeck({
  botId,
  botSessionId,
  botName = DEFAULT_BOT_NAME,
  avatarUrl,
  workspaceId,
  machineId,
  bottomOffset = 148,
  headerLeftSlot,
  headerRightSlot,
  headerLeftXstyle,
  headerRightXstyle,
  showWindowDragStrip = false,
  hideIdentityHeader = false,
  onOpenBotSettings,
  onExpandedChange,
  onScrimWheel,
  onFixConflicts,
  onOpenPr,
  onOpenPreview,
  onOpenSession,
  onReplyInChat,
  onOpenAttachment,
  resolvableAttachmentRefs,
  resolvedAttachmentUrls,
}: {
  botId: BotId;
  botSessionId?: SessionId;
  botName?: string;
  avatarUrl?: string | null;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  bottomOffset?: number;
  headerLeftSlot?: ReactNode;
  headerRightSlot?: ReactNode;
  headerLeftXstyle?: stylex.StyleXStyles;
  headerRightXstyle?: stylex.StyleXStyles;
  showWindowDragStrip?: boolean;
  hideIdentityHeader?: boolean;
  onOpenBotSettings?: () => void;
  onExpandedChange?: (expanded: boolean, peeking: boolean) => void;
  onScrimWheel?: (deltaX: number, deltaY: number) => void;
  onFixConflicts?: (prUrl: string, title?: string) => void;
  onOpenPr?: (
    ownerSessionId: SessionId | null,
    pr: Pick<SessionPullRequestView, 'repoFullName' | 'number' | 'url'>
  ) => boolean | void;
  onOpenPreview?: (target: BotDeckPreviewTarget) => boolean | void;
  onOpenSession?: (sessionId: SessionId) => void;
  onReplyInChat: (card: BotInboxCardDoc) => void;
  onOpenAttachment?: (attachment: BotInboxAttachment) => boolean;
  resolvableAttachmentRefs?: ReadonlySet<string>;
  resolvedAttachmentUrls?: ReadonlyMap<string, string>;
}) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const { cards } = useBotInboxCards({ enabled: true });
  const sendBotCollabAction = useSendBotCollabAction();

  const [globalSelection, setGlobalSelection] = useAtom(botNeedsYouDeckSelectionAtom);
  const selection =
    globalSelection && globalSelection.botId === botId
      ? { bucket: globalSelection.bucket, cardId: globalSelection.cardId }
      : null;
  const setSelection = useCallback(
    (next: { bucket: DeckBucket; cardId: string } | null) => {
      setGlobalSelection(next ? { botId, bucket: next.bucket, cardId: next.cardId } : null);
    },
    [botId, setGlobalSelection]
  );
  const [holdPeeking, setHoldPeeking] = useState(false);
  const [decisionSelection, setDecisionSelection] = useState<Record<string, string>>({});
  const [mergeMethodByCard, setMergeMethodByCard] = useState<Record<string, GitHubMergeMethod>>({});
  const [livePrStateByCard, setLivePrStateByCard] = useState<
    Record<string, 'open' | 'merged' | 'closed' | 'draft'>
  >({});
  const handleLivePrStatusChange = useCallback(
    (cardId: string, state: 'open' | 'merged' | 'closed' | 'draft') => {
      setLivePrStateByCard((prev) =>
        prev[cardId] === state ? prev : { ...prev, [cardId]: state }
      );
    },
    []
  );
  const [secretInputByCard, setSecretInputByCard] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryFn, setRetryFn] = useState<(() => void) | null>(null);
  const [docPreviewOpen, setDocPreviewOpen] = useState(false);
  const [selectedFolderKey, setSelectedFolderKey] = useState<string | null>(null);
  const primaryRef = useRef<HTMLButtonElement | null>(null);

  const buckets = useMemo(() => {
    const mine = Object.values(cards).filter((card) => card.botId === botId);
    const todayStart = startOfLocalTodayMs();
    return {
      active: sortBotInboxCards(mine.filter((c) => c.status === 'active')),
      held: sortBotInboxCards(mine.filter((c) => c.status === 'snoozed' && c.automaticallyHeld)),
      snoozed: sortBotInboxCards(
        mine.filter((c) => c.status === 'snoozed' && !c.automaticallyHeld)
      ),
      resolved: mine
        .filter(
          (c) =>
            (c.status === 'resolved' || c.status === 'closed') &&
            (c.resolvedAt ?? c.updatedAt) >= todayStart
        )
        .sort((a, b) => (b.resolvedAt ?? b.updatedAt) - (a.resolvedAt ?? a.updatedAt)),
    };
  }, [botId, cards]);

  const activeBucket: DeckBucket = selection?.bucket ?? 'active';
  const rawBucketItems = buckets[activeBucket];
  const isSelectionOpen = Boolean(
    selection && rawBucketItems.some((c) => c.id === selection.cardId)
  );
  const boards = useWorkspaceBotBoards(isSelectionOpen ? botId : null);
  const tickets = useWorkspaceBotTickets(isSelectionOpen ? botId : null);
  const boardProjection = useMemo(
    () => resolveBotBoardFolderProjection(boards, tickets),
    [boards, tickets]
  );
  const folderOptions = useMemo(() => {
    if (boardProjection.folders.length === 0) return [];
    const NO_FOLDER_KEY = '__no_folder__';
    const byKey = new Map<string, BotInboxCardDoc[]>();
    let hasMatchedFolder = false;
    for (const card of rawBucketItems) {
      const folderId =
        (card.sourceSessionId
          ? boardProjection.folderIdBySessionId.get(card.sourceSessionId)
          : undefined) ?? NO_FOLDER_KEY;
      if (folderId !== NO_FOLDER_KEY) hasMatchedFolder = true;
      const list = byKey.get(folderId);
      if (list) list.push(card);
      else byKey.set(folderId, [card]);
    }
    if (!hasMatchedFolder) return [];
    const opts: Array<{
      readonly key: string;
      readonly label: string;
      readonly icon?: string;
      readonly items: BotInboxCardDoc[];
    }> = [];
    for (const folder of boardProjection.folders) {
      const items = byKey.get(folder.id);
      if (!items?.length) continue;
      opts.push({
        key: folder.id,
        label: folder.label,
        ...(folder.icon ? { icon: folder.icon } : {}),
        items,
      });
    }
    const unfiled = byKey.get(NO_FOLDER_KEY);
    if (unfiled?.length) {
      opts.push({
        key: NO_FOLDER_KEY,
        label: t('bot.sidebar.noFolder', 'No folder'),
        items: unfiled,
      });
    }
    return opts;
  }, [boardProjection, rawBucketItems, t]);
  const activeFolderOption = selectedFolderKey
    ? (folderOptions.find((f) => f.key === selectedFolderKey) ?? null)
    : null;
  const bucketItems = activeFolderOption ? activeFolderOption.items : rawBucketItems;
  const currentIndex = selection ? bucketItems.findIndex((c) => c.id === selection.cardId) : -1;
  const item = currentIndex >= 0 ? bucketItems[currentIndex] : undefined;
  const isExpanded = Boolean(item);
  const deferredCount = buckets.held.length + buckets.snoozed.length;

  useEffect(() => {
    if (selectedFolderKey && !activeFolderOption) {
      setSelectedFolderKey(null);
    }
  }, [activeFolderOption, selectedFolderKey]);

  useEffect(() => {
    onExpandedChange?.(isExpanded, holdPeeking);
  }, [holdPeeking, isExpanded, onExpandedChange]);

  const closeDeck = useCallback(() => {
    setSelection(null);
    setHoldPeeking(false);
    setError(null);
    setRetryFn(null);
    setDocPreviewOpen(false);
  }, [setSelection]);

  useEffect(() => {
    if (!selection || currentIndex >= 0) return;
    const next = buckets[selection.bucket][0];
    if (next) {
      setSelection({ bucket: selection.bucket, cardId: next.id });
    } else {
      setSelection(null);
      setHoldPeeking(false);
    }
  }, [buckets, currentIndex, selection, setSelection]);

  useEffect(() => {
    if (!isExpanded) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let peeking = false;
    const stopPeek = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (peeking) {
        peeking = false;
        setHoldPeeking(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      );
      if (event.key === 'Escape' && !inEditable) {
        event.preventDefault();
        stopPeek();
        closeDeck();
        return;
      }
      if (event.key === 'Enter' && event.altKey && !inEditable) {
        event.preventDefault();
        primaryRef.current?.click();
        return;
      }
      if (event.key !== 'Alt' || event.metaKey || event.ctrlKey || event.shiftKey) {
        stopPeek();
        return;
      }
      if (event.repeat || timer) return;
      timer = setTimeout(() => {
        timer = null;
        peeking = true;
        setHoldPeeking(true);
      }, 180);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Alt') stopPeek();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', stopPeek);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', stopPeek);
      stopPeek();
    };
  }, [closeDeck, isExpanded]);

  const runAction = async (
    card: BotInboxCardDoc,
    action: Parameters<typeof sendBotInboxAction>[0]['action']
  ) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setRetryFn(null);
    const result = await sendBotInboxAction({
      machineId,
      workspaceId,
      sessionId: card.sourceSessionId as SessionId,
      action,
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.error || t('inbox.bot.actionFailed', 'Could not update this card'));
      setRetryFn(() => () => void runAction(card, action));
      return false;
    }
    return true;
  };

  const runCollab = async (card: BotInboxCardDoc, optionId: string) => {
    const requestId = card.subjectRef?.startsWith('collab_request:')
      ? card.subjectRef.slice('collab_request:'.length)
      : '';
    if (!requestId || busy) return;
    setBusy(true);
    setError(null);
    const decision =
      optionId === 'approve'
        ? ({ kind: 'approve', reviewBeforeSend: false } as const)
        : optionId === 'draft'
          ? ({ kind: 'approve', reviewBeforeSend: true } as const)
          : optionId === 'decline'
            ? ({ kind: 'reject' } as const)
            : ({ kind: 'acknowledge' } as const);
    const res = await sendBotCollabAction(
      {
        id: card.botId as BotId,
        machineId,
        activeSessionId: (card.sourceSessionId ?? botSessionId ?? card.botId) as SessionId,
      },
      requestId,
      decision
    );
    setBusy(false);
    if (!res) setError(t('inbox.bot.actionFailed', 'Could not update this card'));
  };

  const answerPermission = async (
    card: BotInboxCardDoc,
    kind: 'allow_once' | 'allow_always' | 'reject_once'
  ) => {
    const permissionRef = parsePermissionSubjectRef(card.subjectRef);
    if (!permissionRef || busy || !runtime?.requestSessionInteractions || !currentUserId) return;
    setBusy(true);
    setError(null);
    try {
      const targetSessionId = permissionRef.sessionId as SessionId;
      const listed = (await runtime.requestSessionInteractions(
        machineId,
        targetSessionId,
        currentUserId,
        { action: 'list' }
      )) as {
        pending?: Array<{
          interactionId?: string;
          turnId?: string;
          toolCall?: {
            permissionRequest?: {
              requestId?: string;
              options?: Array<{ kind?: string; optionId?: string }>;
            };
          };
        }>;
      };
      const pending = listed.pending?.find(
        (entry) =>
          entry.interactionId === permissionRef.interactionId ||
          entry.toolCall?.permissionRequest?.requestId === permissionRef.interactionId
      );
      const request = pending?.toolCall?.permissionRequest;
      if (!pending?.interactionId || !pending.turnId || !request?.requestId) {
        throw new Error('This permission request is no longer pending.');
      }
      const option = request.options?.find((c) => c.kind === kind);
      const result = (await runtime.requestSessionInteractions(
        machineId,
        targetSessionId,
        currentUserId,
        {
          action: 'respond',
          reply: {
            interactionId: pending.interactionId,
            turnId: pending.turnId,
            requestId: request.requestId,
            responseId: crypto.randomUUID(),
            outcome: { outcome: 'selected', optionId: option?.optionId ?? kind },
          },
        }
      )) as { disposition?: string };
      if (result.disposition === 'rejected') throw new Error('Permission answer was rejected.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not answer the permission request.');
    } finally {
      setBusy(false);
    }
  };

  const openCollapsed = () => {
    if (buckets.active[0]) {
      setSelection({ bucket: 'active', cardId: buckets.active[0].id });
    } else if (buckets.held[0]) {
      setSelection({ bucket: 'held', cardId: buckets.held[0].id });
    } else if (buckets.snoozed[0]) {
      setSelection({ bucket: 'snoozed', cardId: buckets.snoozed[0].id });
    } else {
      onOpenBotSettings?.();
    }
  };

  const bucketTitle =
    activeBucket === 'active'
      ? t('inbox.bot.needsYou', 'Needs you')
      : activeBucket === 'held'
        ? t('inbox.bot.onHoldBadge', 'On hold')
        : activeBucket === 'resolved'
          ? t('inbox.bot.resolvedToday', 'Resolved today')
          : t('inbox.bot.snoozedBadge', 'Snoozed');
  const isDeferred = activeBucket === 'held' || activeBucket === 'snoozed';
  const isResolvedBucket = activeBucket === 'resolved';
  const genericSettleAllowed = item ? isGenericInboxSettleAllowed(item) : false;
  const isPrCard = Boolean(
    item && (item.kind === 'pr_gate' || (item.subject?.kind === 'pr' && item.subject.url))
  );
  const livePrLifecycle = item ? livePrStateByCard[item.id] : undefined;
  const canDeferOrDismiss = genericSettleAllowed || isPrCard;
  const activeMergeMethod: GitHubMergeMethod = item
    ? (mergeMethodByCard[item.id] ?? item.subject?.mergeMethod ?? 'squash')
    : 'squash';
  const mergeMethodLabel = (method: GitHubMergeMethod) =>
    method === 'merge'
      ? t('inbox.bot.mergeCommit', 'Create a merge commit')
      : method === 'rebase'
        ? t('inbox.bot.mergeRebase', 'Rebase and merge')
        : t('inbox.bot.mergeSquash', 'Squash and merge');
  const permissionRef = item ? parsePermissionSubjectRef(item.subjectRef) : null;
  const secretRef = item ? parseSecretSubjectRef(item.subjectRef) : null;
  const secretInputValue = item ? (secretInputByCard[item.id] ?? '') : '';
  const collabRequestId = item?.subjectRef?.startsWith('collab_request:')
    ? item.subjectRef.slice('collab_request:'.length)
    : null;
  const defaultDecisionId =
    item?.options?.find((opt) => opt.recommended)?.id ?? item?.options?.[0]?.id ?? '';
  const selectedDecisionKey = item ? (decisionSelection[item.id] ?? defaultDecisionId) : '';
  const prUrl =
    item?.subject?.kind === 'pr' && item.subject.url && isSafeHttpUrl(item.subject.url)
      ? item.subject.url
      : undefined;
  const docSubject = item?.subject?.kind === 'doc' ? item.subject : undefined;

  const handlePrimaryDecision = () => {
    if (!item) return;
    if (selectedDecisionKey === OTHER_CHOICE_KEY) {
      closeDeck();
      onReplyInChat(item);
      return;
    }
    const chosen = item.options?.find((opt) => opt.id === selectedDecisionKey);
    if (!chosen) return;
    if (collabRequestId) {
      void runCollab(item, chosen.id);
    } else {
      void runAction(item, {
        kind: 'resolve',
        cardId: item.id,
        optionId: chosen.id,
        note: chosen.label,
      });
    }
  };

  return (
    <>
      {/* 1. Click-outside scrim */}
      <AnimatePresence>
        {isExpanded && !holdPeeking ? (
          <motion.div
            key="bot-inbox-scrim"
            aria-hidden="true"
            data-bot-needs-you-scrim=""
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={closeDeck}
            onWheel={(event) => {
              onScrimWheel?.(event.deltaX, event.deltaY);
            }}
            {...stylex.props(styles.scrim)}
          />
        ) : null}
      </AnimatePresence>

      {/* 2. Single Top Row: left controls + centered 52px avatar/pill + right actions */}
      {showWindowDragStrip ? <WindowDragStrip xstyle={styles.dragStrip} /> : null}
      {!hideIdentityHeader || buckets.active.length > 0 || deferredCount > 0 ? (
        <div {...stylex.props(styles.headerIdentity)} data-bot-header-identity="">
          <div {...stylex.props(styles.headerSide, styles.headerSideLeft, headerLeftXstyle)}>
            {headerLeftSlot ? (
              <div
                className={cn(
                  stylex.props(styles.headerSideInteractive).className,
                  WINDOW_DRAG_EXEMPT_CLASS
                )}
              >
                {headerLeftSlot}
              </div>
            ) : null}
          </div>

          <div {...stylex.props(styles.headerCenter)}>
            {!hideIdentityHeader ? (
              <button
                type="button"
                aria-label={`${botName} settings`}
                onClick={() => onOpenBotSettings?.()}
                className={cn(stylex.props(styles.avatarBtn).className, WINDOW_DRAG_EXEMPT_CLASS)}
              >
                <img
                  src={avatarUrl || coordinatorIdleAvatarUrl}
                  alt=""
                  width={52}
                  height={52}
                  draggable={false}
                  {...stylex.props(styles.avatarImg)}
                />
              </button>
            ) : null}

            <AnimatePresence initial={false}>
              {!isExpanded &&
              (!hideIdentityHeader || buckets.active.length > 0 || deferredCount > 0) ? (
                <motion.button
                  key="bot-identity-pill"
                  type="button"
                  data-bot-needs-you-pill=""
                  initial={{ opacity: 0, scale: 0.9, filter: 'blur(4px)' }}
                  animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
                  exit={{ opacity: 0, scale: 0.9, filter: 'blur(4px)' }}
                  transition={SPRING_FAST}
                  onClick={openCollapsed}
                  className={cn(
                    stylex.props(styles.identityPill).className,
                    WINDOW_DRAG_EXEMPT_CLASS
                  )}
                >
                  {!hideIdentityHeader ? (
                    <span {...stylex.props(styles.pillName)}>{botName}</span>
                  ) : null}
                  {buckets.active.length > 0 ? (
                    <span {...stylex.props(styles.pillAttention)}>
                      <span {...stylex.props(styles.pillDot)} aria-hidden="true" />
                      <span>
                        {buckets.active.length === 1
                          ? t('inbox.bot.needYouOne', '1 needs you')
                          : t('inbox.bot.needYouMany', '{{count}} need you', {
                              count: buckets.active.length,
                            })}
                      </span>
                      {deferredCount > 0 ? (
                        <span {...stylex.props(styles.pillMuted)}>{`+${deferredCount}`}</span>
                      ) : null}
                    </span>
                  ) : deferredCount > 0 ? (
                    <span {...stylex.props(styles.pillMuted)}>
                      {buckets.held.length > 0
                        ? t('inbox.bot.onHoldCount', '{{count}} on hold', {
                            count: buckets.held.length,
                          })
                        : t('inbox.bot.snoozedCount', '{{count}} snoozed', {
                            count: buckets.snoozed.length,
                          })}
                    </span>
                  ) : null}
                </motion.button>
              ) : null}
            </AnimatePresence>
          </div>

          <div {...stylex.props(styles.headerSide, styles.headerSideRight, headerRightXstyle)}>
            {headerRightSlot ? (
              <div
                className={cn(
                  stylex.props(styles.headerSideInteractive).className,
                  WINDOW_DRAG_EXEMPT_CLASS
                )}
              >
                {headerRightSlot}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 3. Morphing Floating NeedsYouDeck Card (origin-top, blur + spring) */}
      <AnimatePresence>
        {isExpanded && item ? (
          <div
            {...stylex.props(styles.deckWrap)}
            style={{ bottom: bottomOffset }}
            data-bot-needs-you-deck=""
          >
            <motion.section
              key="bot-needs-you-card"
              role="dialog"
              aria-label={`${bucketTitle} (${currentIndex + 1} of ${bucketItems.length})`}
              initial={{ opacity: 0, scale: 0.92, y: -8, filter: 'blur(5px)' }}
              animate={{
                opacity: holdPeeking ? 0.08 : 1,
                scale: 1,
                y: 0,
                filter: 'blur(0px)',
              }}
              exit={{
                opacity: 0,
                scale: 0.88,
                y: -8,
                filter: 'blur(5px)',
                transition: SPRING_EXIT_FAST,
              }}
              transition={SPRING_MODERATE}
              {...stylex.props(styles.card, holdPeeking && styles.cardPeeking)}
            >
              <header {...stylex.props(styles.header)}>
                <div {...stylex.props(styles.headerLeft)}>
                  <span {...stylex.props(styles.bucketTitle)}>{bucketTitle}</span>
                  <span {...stylex.props(styles.bucketCount)}>
                    {`${currentIndex + 1}/${bucketItems.length}`}
                  </span>
                  {folderOptions.length > 0 ? (
                    <Menu.Root>
                      <Menu.Trigger
                        render={
                          <button
                            type="button"
                            data-bot-deck-folder-filter=""
                            {...stylex.props(styles.folderFilterBtn)}
                          />
                        }
                      >
                        {activeFolderOption?.icon &&
                        /[^\x20-\x7E]/.test(activeFolderOption.icon) ? (
                          <span aria-hidden="true">{activeFolderOption.icon}</span>
                        ) : (
                          <Folder size={13} aria-hidden="true" />
                        )}
                        <span {...stylex.props(styles.folderFilterLabel)}>
                          {activeFolderOption
                            ? activeFolderOption.label
                            : t('inbox.bot.allFolders', 'All folders')}
                        </span>
                        <ChevronDown size={12} aria-hidden="true" />
                      </Menu.Trigger>
                      <Menu.Content align="start">
                        <Menu.Item
                          onClick={() => {
                            setSelectedFolderKey(null);
                            if (rawBucketItems[0]) {
                              setSelection({ bucket: activeBucket, cardId: rawBucketItems[0].id });
                            }
                          }}
                        >
                          {`${t('inbox.bot.allFolders', 'All folders')} (${rawBucketItems.length})`}
                        </Menu.Item>
                        <Menu.Separator />
                        {folderOptions.map((opt) => (
                          <Menu.Item
                            key={opt.key}
                            onClick={() => {
                              setSelectedFolderKey(opt.key);
                              if (opt.items[0]) {
                                setSelection({ bucket: activeBucket, cardId: opt.items[0].id });
                              }
                            }}
                          >
                            {`${opt.icon && /[^\x20-\x7E]/.test(opt.icon) ? `${opt.icon} ` : ''}${opt.label} (${opt.items.length})`}
                          </Menu.Item>
                        ))}
                      </Menu.Content>
                    </Menu.Root>
                  ) : null}
                </div>

                <div {...stylex.props(styles.headerRight)}>
                  <button
                    type="button"
                    aria-label={t('inbox.bot.prevItem', 'Previous item')}
                    disabled={currentIndex <= 0}
                    onClick={() => {
                      const prev = bucketItems[currentIndex - 1];
                      if (prev) {
                        setError(null);
                        setSelection({ bucket: activeBucket, cardId: prev.id });
                      }
                    }}
                    {...stylex.props(styles.headerIconBtn)}
                  >
                    <ChevronUp size={16} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={t('inbox.bot.nextItem', 'Next item')}
                    disabled={currentIndex >= bucketItems.length - 1}
                    onClick={() => {
                      const next = bucketItems[currentIndex + 1];
                      if (next) {
                        setError(null);
                        setSelection({ bucket: activeBucket, cardId: next.id });
                      }
                    }}
                    {...stylex.props(styles.headerIconBtn)}
                  >
                    <ChevronDown size={16} aria-hidden="true" />
                  </button>

                  <Menu.Root>
                    <Menu.Trigger
                      render={
                        <button
                          type="button"
                          aria-label={t('inbox.bot.moreCardActions', 'Card options')}
                          {...stylex.props(styles.headerIconBtn)}
                        />
                      }
                    >
                      <MoreHorizontal size={16} aria-hidden="true" />
                    </Menu.Trigger>
                    <Menu.Content align="end">
                      <Menu.Item
                        icon={MessageSquare}
                        onClick={() => {
                          closeDeck();
                          onReplyInChat(item);
                        }}
                      >
                        {t('inbox.bot.replyInChat', 'Reply in chat')}
                      </Menu.Item>
                      {item.sourceSessionId &&
                      item.sourceSessionId !== botSessionId &&
                      onOpenSession ? (
                        <Menu.Item
                          icon={ClipboardList}
                          onClick={() => {
                            closeDeck();
                            onOpenSession(item.sourceSessionId as SessionId);
                          }}
                        >
                          {t('bot.actions.openTask', 'Open task')}
                        </Menu.Item>
                      ) : null}
                      {prUrl ? (
                        <Menu.Item icon={ExternalLink} onClick={() => void openExternalUrl(prUrl)}>
                          {t('inbox.bot.openGithub', 'Open on GitHub')}
                        </Menu.Item>
                      ) : null}
                      {canDeferOrDismiss && activeBucket === 'active' ? (
                        <>
                          <Menu.Separator />
                          <Menu.Item
                            icon={Clock}
                            onClick={() =>
                              void runAction(item, {
                                kind: 'snooze',
                                cardId: item.id,
                                until: snoozeUntil('hour'),
                              })
                            }
                          >
                            {t('inbox.bot.snoozeOneHour', 'Snooze for 1 hour')}
                          </Menu.Item>
                          <Menu.Item
                            icon={Clock}
                            onClick={() =>
                              void runAction(item, {
                                kind: 'snooze',
                                cardId: item.id,
                                until: snoozeUntil('tomorrow'),
                              })
                            }
                          >
                            {t('inbox.bot.snoozeTomorrow', 'Tomorrow morning (09:00)')}
                          </Menu.Item>
                          <Menu.Item
                            icon={Clock}
                            onClick={() =>
                              void runAction(item, {
                                kind: 'snooze',
                                cardId: item.id,
                                until: snoozeUntil('monday'),
                              })
                            }
                          >
                            {t('inbox.bot.snoozeMonday', 'Next Monday (09:00)')}
                          </Menu.Item>
                        </>
                      ) : canDeferOrDismiss && isDeferred ? (
                        <>
                          <Menu.Separator />
                          <Menu.Item
                            onClick={() =>
                              void runAction(item, { kind: 'unsnooze', cardId: item.id })
                            }
                          >
                            {t('inbox.bot.bringBack', 'Bring back to Needs you')}
                          </Menu.Item>
                        </>
                      ) : null}
                      <Menu.Separator />
                      {buckets.active.length > 0 ? (
                        <Menu.Item
                          onClick={() =>
                            setSelection({ bucket: 'active', cardId: buckets.active[0]!.id })
                          }
                        >
                          {`${t('inbox.bot.needsYou', 'Needs you')} (${buckets.active.length})`}
                        </Menu.Item>
                      ) : null}
                      {buckets.held.length > 0 ? (
                        <Menu.Item
                          onClick={() =>
                            setSelection({ bucket: 'held', cardId: buckets.held[0]!.id })
                          }
                        >
                          {`${t('inbox.bot.onHoldBadge', 'On hold')} (${buckets.held.length})`}
                        </Menu.Item>
                      ) : null}
                      {buckets.snoozed.length > 0 ? (
                        <Menu.Item
                          onClick={() =>
                            setSelection({ bucket: 'snoozed', cardId: buckets.snoozed[0]!.id })
                          }
                        >
                          {`${t('inbox.bot.snoozedBadge', 'Snoozed')} (${buckets.snoozed.length})`}
                        </Menu.Item>
                      ) : null}
                      {buckets.resolved.length > 0 ? (
                        <Menu.Item
                          onClick={() =>
                            setSelection({ bucket: 'resolved', cardId: buckets.resolved[0]!.id })
                          }
                        >
                          {`${t('inbox.bot.resolvedToday', 'Resolved today')} (${buckets.resolved.length})`}
                        </Menu.Item>
                      ) : null}
                    </Menu.Content>
                  </Menu.Root>

                  <button
                    type="button"
                    aria-label={t('inbox.bot.closeDeck', 'Close Needs you')}
                    onClick={closeDeck}
                    {...stylex.props(styles.headerIconBtn)}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </div>
              </header>

              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={item.id}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={SPRING_FAST}
                  {...stylex.props(styles.body)}
                >
                  <div {...stylex.props(styles.titleBlock)}>
                    <h2 {...stylex.props(styles.title, isResolvedBucket && styles.titleResolved)}>
                      {item.title}
                    </h2>
                    <div {...stylex.props(styles.metaLine)}>
                      <KindMeta kind={item.kind} />
                      {item.tickets?.length
                        ? item.tickets.map((ticket) => (
                            <span key={ticket} {...stylex.props(styles.effortBadge)}>
                              {ticket}
                            </span>
                          ))
                        : null}
                      <span>
                        {formatRelative(
                          item.engagedAt || item.updatedAt || item.createdAt,
                          t('inbox.bot.justNow', 'Just now')
                        )}
                      </span>
                      {item.effort && item.effort !== 'quick' ? (
                        <span {...stylex.props(styles.effortBadge)}>
                          {item.effort === 'deep'
                            ? t('inbox.bot.effortDeep', 'Deep review')
                            : t('inbox.bot.effortShort', 'Short')}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {item.details || item.summary ? (
                    <div {...stylex.props(styles.summary)}>
                      <MarkdownRenderer
                        text={item.details || item.summary || ''}
                        compact
                        flush
                        allowImages={false}
                      />
                    </div>
                  ) : null}

                  {item.attachments?.length ? (
                    <BotAttachmentList
                      attachments={item.attachments}
                      sessionId={item.sourceSessionId as SessionId}
                      showPreviews
                      resolvedMediaUrls={resolvedAttachmentUrls}
                      onOpenAttachment={onOpenAttachment}
                      resolvableRefs={resolvableAttachmentRefs}
                    />
                  ) : null}

                  {prUrl ? (
                    <DeckPrSubjectCard
                      item={item}
                      prUrl={prUrl}
                      workspaceId={workspaceId}
                      machineId={machineId}
                      onLivePrStatusChange={handleLivePrStatusChange}
                      onOpenPr={
                        onOpenPr
                          ? (ownerId, pr) => {
                              const opened = onOpenPr(ownerId, pr);
                              if (opened !== false) closeDeck();
                              return opened;
                            }
                          : undefined
                      }
                      onFixConflicts={
                        onFixConflicts
                          ? (url, title) => {
                              closeDeck();
                              onFixConflicts(url, title);
                            }
                          : undefined
                      }
                    />
                  ) : null}

                  {(() => {
                    if (!onOpenPreview) return null;
                    const targetSessionId =
                      item.subject?.kind === 'preview'
                        ? item.subject.targetSessionId
                        : prUrl
                          ? item.subject?.previewSessionId
                          : undefined;
                    if (!targetSessionId) return null;
                    const previewKind = item.subject?.previewKind ?? 'web';
                    const previewUrl =
                      item.subject?.kind === 'preview' ? item.subject.url : undefined;
                    const isSim = previewKind === 'ios_simulator';
                    return (
                      <button
                        type="button"
                        data-bot-deck-preview-card=""
                        onClick={() => {
                          const opened = onOpenPreview({
                            sessionId: targetSessionId as SessionId,
                            previewKind,
                            ...(previewUrl ? { url: previewUrl } : {}),
                            ...(item.subject?.deviceLabel
                              ? { label: item.subject.deviceLabel }
                              : {}),
                          });
                          if (opened !== false) closeDeck();
                        }}
                        {...stylex.props(styles.subjectCard)}
                      >
                        <span {...stylex.props(styles.docOpenRow)}>
                          <span {...stylex.props(styles.subjectCardTitle)}>
                            {isSim ? (
                              <Smartphone size={13} aria-hidden="true" />
                            ) : (
                              <Monitor size={13} aria-hidden="true" />
                            )}{' '}
                            {item.subject?.deviceLabel ||
                              (isSim
                                ? t('inbox.bot.iosSimulator', 'iOS Simulator')
                                : t('inbox.bot.webPreview', 'Web Preview'))}
                          </span>
                          <span {...stylex.props(styles.docOpenBadge)}>
                            {isSim
                              ? t('inbox.bot.openSimulator', 'Open Simulator')
                              : t('inbox.bot.openPreview', 'Open Preview')}
                          </span>
                        </span>
                        {previewUrl ? (
                          <span {...stylex.props(styles.subjectCardMeta)}>
                            <span {...stylex.props(styles.monoText)}>{previewUrl}</span>
                          </span>
                        ) : null}
                      </button>
                    );
                  })()}

                  {docSubject ? (
                    <button
                      type="button"
                      onClick={() => {
                        if (docSubject.url && isSafeHttpUrl(docSubject.url)) {
                          void openExternalUrl(docSubject.url);
                        } else {
                          setDocPreviewOpen(true);
                        }
                      }}
                      {...stylex.props(styles.subjectCard)}
                    >
                      <span {...stylex.props(styles.docOpenRow)}>
                        <span {...stylex.props(styles.subjectCardTitle)}>
                          <FileText size={13} aria-hidden="true" />{' '}
                          {docSubject.filename || item.title}
                        </span>
                        <span {...stylex.props(styles.docOpenBadge)}>
                          {t('inbox.bot.openDoc', 'Open')}
                        </span>
                      </span>
                      <span {...stylex.props(styles.subjectCardMeta)}>
                        {docSubject.lineCount !== undefined ? (
                          <span>
                            {t('inbox.bot.linesCount', '{{count}} lines', {
                              count: docSubject.lineCount,
                            })}
                          </span>
                        ) : null}
                        {docSubject.pageCount !== undefined ? (
                          <span>
                            {t('inbox.bot.pagesCount', '{{count}} pages', {
                              count: docSubject.pageCount,
                            })}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  ) : null}

                  {permissionRef ? (
                    <>
                      <div {...stylex.props(styles.monoBox)}>{item.subjectRef}</div>
                      <p {...stylex.props(styles.hint)}>
                        {t(
                          'inbox.bot.permissionScopeHint',
                          'Allow all for this session grants full access to this root session tree only; future sessions remain protected.'
                        )}
                      </p>
                    </>
                  ) : null}

                  {item.kind === 'secret' ? (
                    secretRef && activeBucket === 'active' ? (
                      <div {...stylex.props(styles.secretFieldWrap)} data-bot-secret-form="">
                        <div {...stylex.props(styles.secretHeader)}>
                          <KeyRound size={14} aria-hidden="true" />
                          <span>{secretRef.variable}</span>
                        </div>
                        <input
                          type="password"
                          autoComplete="off"
                          spellCheck={false}
                          disabled={busy}
                          value={secretInputValue}
                          onChange={(event) => {
                            const val = event.target.value;
                            setSecretInputByCard((prev) => ({ ...prev, [item.id]: val }));
                          }}
                          placeholder={t('inbox.bot.secretPlaceholder', 'Paste value…')}
                          aria-label={secretRef.variable}
                          data-bot-secret-input=""
                          {...stylex.props(styles.secretInput)}
                        />
                      </div>
                    ) : (
                      <div {...stylex.props(styles.secretBox)}>
                        <KeyRound size={15} aria-hidden="true" />
                        <span>
                          {secretRef
                            ? `${secretRef.variable} · ${t('inbox.bot.secretStoredHint', 'Stored locally on the host machine.')}`
                            : t(
                                'inbox.bot.secretDomain',
                                'Credentials are managed in the native connector dialog.'
                              )}
                        </span>
                      </div>
                    )
                  ) : null}

                  {item.kind === 'decision' && activeBucket === 'active' ? (
                    <div {...stylex.props(styles.options)}>
                      {(item.options ?? []).map((opt, optIdx) => {
                        const isSelected = selectedDecisionKey === opt.id;
                        const letter = String.fromCharCode(65 + (optIdx % 26));
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              setDecisionSelection((prev) => ({ ...prev, [item.id]: opt.id }))
                            }
                            {...stylex.props(styles.option, isSelected && styles.optionSelected)}
                          >
                            <span {...stylex.props(styles.optionLeft)}>
                              <span
                                {...stylex.props(
                                  styles.letter,
                                  isSelected && styles.letterSelected
                                )}
                              >
                                {letter}
                              </span>
                              <span>
                                <span {...stylex.props(styles.optionLabel)}>{opt.label}</span>
                                {opt.description ? (
                                  <p {...stylex.props(styles.optionDesc)}>{opt.description}</p>
                                ) : null}
                              </span>
                            </span>
                            {opt.recommended ? (
                              <span {...stylex.props(styles.recBadge)}>
                                <Star size={11} aria-hidden="true" />
                                <span>{t('inbox.bot.recommended', 'Recommended')}</span>
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        onClick={() => {
                          setDecisionSelection((prev) => ({
                            ...prev,
                            [item.id]: OTHER_CHOICE_KEY,
                          }));
                          closeDeck();
                          onReplyInChat(item);
                        }}
                        {...stylex.props(
                          styles.otherOption,
                          selectedDecisionKey === OTHER_CHOICE_KEY && styles.optionSelected
                        )}
                      >
                        <span {...stylex.props(styles.otherOptionLeft)}>
                          <MessageSquare size={13} aria-hidden="true" />
                          <span>
                            {t('inbox.bot.otherReplyInChat', 'Other (reply in chat below)')}
                          </span>
                        </span>
                      </button>
                    </div>
                  ) : null}

                  {error ? (
                    <div role="alert" {...stylex.props(styles.errorBox)}>
                      <AlertCircle size={14} aria-hidden="true" />
                      <span>{error}</span>
                      {retryFn ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={retryFn}
                          {...stylex.props(styles.retryBtn)}
                        >
                          <RotateCcw size={11} aria-hidden="true" />
                          <span>{t('inbox.bot.retry', 'Retry')}</span>
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </motion.div>
              </AnimatePresence>

              <footer {...stylex.props(styles.footer)} data-bot-needs-you-footer="">
                {!isResolvedBucket && (permissionRef || canDeferOrDismiss) ? (
                  <div {...stylex.props(styles.splitPill)}>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        if (isDeferred && canDeferOrDismiss) {
                          void runAction(item, { kind: 'unsnooze', cardId: item.id });
                        } else if (permissionRef) {
                          void answerPermission(item, 'reject_once');
                        } else if (canDeferOrDismiss) {
                          void runAction(item, { kind: 'dismiss', cardId: item.id });
                        }
                      }}
                      {...stylex.props(styles.splitMain)}
                    >
                      {isDeferred && canDeferOrDismiss
                        ? item.automaticallyHeld
                          ? t('inbox.bot.bringBack', 'Bring back to Needs you')
                          : t('inbox.bot.returnToQueue', 'Return to queue')
                        : permissionRef
                          ? t('inbox.bot.reject', 'Reject')
                          : t('inbox.bot.dismiss', 'Dismiss')}
                    </button>
                    <Menu.Root>
                      <Menu.Trigger
                        render={
                          <button
                            type="button"
                            aria-label={t('inbox.bot.moreActions', 'More actions')}
                            {...stylex.props(styles.splitCaret)}
                          />
                        }
                      >
                        <ChevronDown size={13} aria-hidden="true" />
                      </Menu.Trigger>
                      <Menu.Content align="end">
                        {canDeferOrDismiss ? (
                          <>
                            <Menu.Item
                              icon={Clock}
                              onClick={() =>
                                void runAction(item, {
                                  kind: 'snooze',
                                  cardId: item.id,
                                  until: snoozeUntil('hour'),
                                })
                              }
                            >
                              {t('inbox.bot.snoozeOneHour', 'Snooze for 1 hour')}
                            </Menu.Item>
                            <Menu.Item
                              icon={Clock}
                              onClick={() =>
                                void runAction(item, {
                                  kind: 'snooze',
                                  cardId: item.id,
                                  until: snoozeUntil('tomorrow'),
                                })
                              }
                            >
                              {t('inbox.bot.snoozeTomorrow', 'Tomorrow morning (09:00)')}
                            </Menu.Item>
                            <Menu.Item
                              icon={Clock}
                              onClick={() =>
                                void runAction(item, {
                                  kind: 'snooze',
                                  cardId: item.id,
                                  until: snoozeUntil('monday'),
                                })
                              }
                            >
                              {t('inbox.bot.snoozeMonday', 'Next Monday (09:00)')}
                            </Menu.Item>
                            <Menu.Separator />
                          </>
                        ) : null}
                        <Menu.Item
                          icon={MessageSquare}
                          onClick={() => {
                            closeDeck();
                            onReplyInChat(item);
                          }}
                        >
                          {t('inbox.bot.replyInChat', 'Reply in chat')}
                        </Menu.Item>
                      </Menu.Content>
                    </Menu.Root>
                  </div>
                ) : null}

                {activeBucket === 'active' && item.kind === 'secret' && secretRef ? (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setSecretInputByCard((prev) => {
                          const next = { ...prev };
                          delete next[item.id];
                          return next;
                        });
                        void runAction(item, {
                          kind: 'decline_secret',
                          cardId: item.id,
                        });
                      }}
                      {...stylex.props(styles.secondaryPill)}
                    >
                      {t('inbox.bot.decline', 'Decline')}
                    </button>
                    <button
                      ref={primaryRef}
                      type="button"
                      disabled={busy || !secretInputValue}
                      onClick={() => {
                        const valueToSubmit = secretInputValue;
                        void runAction(item, {
                          kind: 'submit_secret',
                          cardId: item.id,
                          secretValue: valueToSubmit,
                        }).then((ok) => {
                          if (ok) {
                            setSecretInputByCard((prev) => {
                              const next = { ...prev };
                              delete next[item.id];
                              return next;
                            });
                          }
                        });
                      }}
                      {...stylex.props(styles.primaryPill)}
                    >
                      {t('inbox.bot.saveSecret', 'Save secret')}
                    </button>
                  </>
                ) : null}

                {activeBucket === 'active' && permissionRef ? (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void answerPermission(item, 'allow_always')}
                      {...stylex.props(styles.secondaryPill)}
                    >
                      {t('inbox.bot.allowAllSession', 'Allow all for this session')}
                    </button>
                    <button
                      ref={primaryRef}
                      type="button"
                      disabled={busy}
                      onClick={() => void answerPermission(item, 'allow_once')}
                      {...stylex.props(styles.primaryPill)}
                    >
                      {t('inbox.bot.approveOnce', 'Approve once')}
                    </button>
                  </>
                ) : null}

                {activeBucket === 'active' && item.kind === 'decision' ? (
                  <button
                    ref={primaryRef}
                    type="button"
                    disabled={busy || !selectedDecisionKey}
                    onClick={handlePrimaryDecision}
                    {...stylex.props(styles.primaryPill)}
                  >
                    {selectedDecisionKey === OTHER_CHOICE_KEY
                      ? t('inbox.bot.replyInChat', 'Reply in chat')
                      : t('inbox.bot.confirmChoice', 'Confirm choice')}
                  </button>
                ) : null}

                {activeBucket === 'active' && item.kind === 'approval' && !permissionRef ? (
                  collabRequestId && item.options && item.options.length > 1 ? (
                    <>
                      {[...item.options]
                        .sort(
                          (a, b) => Number(Boolean(a.recommended)) - Number(Boolean(b.recommended))
                        )
                        .map((opt, idx, arr) => {
                          const isPrimary = Boolean(opt.recommended) || idx === arr.length - 1;
                          return (
                            <button
                              key={opt.id}
                              ref={isPrimary ? primaryRef : undefined}
                              type="button"
                              disabled={busy}
                              onClick={() => void runCollab(item, opt.id)}
                              {...stylex.props(
                                isPrimary ? styles.primaryPill : styles.secondaryPill
                              )}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                    </>
                  ) : (
                    <button
                      ref={primaryRef}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        const opt = item.options?.[0];
                        if (collabRequestId) {
                          void runCollab(item, opt?.id ?? 'approve');
                          return;
                        }
                        const label =
                          item.subject?.approvalLabel ||
                          opt?.label ||
                          t('inbox.bot.approve', 'Approve');
                        void runAction(item, {
                          kind: 'resolve',
                          cardId: item.id,
                          ...(opt?.id ? { optionId: opt.id } : {}),
                          note: label,
                        });
                      }}
                      {...stylex.props(styles.primaryPill)}
                    >
                      {item.subject?.approvalLabel ||
                        item.options?.[0]?.label ||
                        t('inbox.bot.approve', 'Approve')}
                    </button>
                  )
                ) : null}

                {activeBucket === 'active' &&
                !isPrCard &&
                (item.kind === 'freeform' ||
                  item.kind === 'review_ready' ||
                  item.kind === 'handoff' ||
                  item.kind === 'next_step') ? (
                  item.options && item.options.length > 0 ? (
                    item.options.slice(0, 3).map((opt, idx, arr) => {
                      const isPrimary = idx === arr.length - 1;
                      return (
                        <button
                          key={opt.id}
                          ref={isPrimary ? primaryRef : undefined}
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void runAction(item, {
                              kind: 'resolve',
                              cardId: item.id,
                              optionId: opt.id,
                              note: opt.label,
                            })
                          }
                          {...stylex.props(isPrimary ? styles.primaryPill : styles.secondaryPill)}
                        >
                          {opt.label}
                        </button>
                      );
                    })
                  ) : (
                    <button
                      ref={primaryRef}
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void runAction(item, {
                          kind: 'resolve',
                          cardId: item.id,
                          note: t('inbox.bot.done', 'Done'),
                        })
                      }
                      {...stylex.props(styles.primaryPill)}
                    >
                      {t('inbox.bot.done', 'Done')}
                    </button>
                  )
                ) : null}

                {activeBucket === 'active' &&
                item.kind === 'fyi' &&
                (genericSettleAllowed || Boolean(collabRequestId)) ? (
                  <button
                    ref={primaryRef}
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (collabRequestId) {
                        void runCollab(item, item.options?.[0]?.id ?? 'acknowledge');
                        return;
                      }
                      void runAction(item, { kind: 'dismiss', cardId: item.id });
                    }}
                    {...stylex.props(styles.primaryPill)}
                  >
                    {item.options?.[0]?.label || t('inbox.bot.gotIt', 'Got it')}
                  </button>
                ) : null}

                {activeBucket === 'active' && isPrCard && prUrl ? (
                  livePrLifecycle === 'merged' ? (
                    <button
                      ref={primaryRef}
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void runAction(item, {
                          kind: 'approve_merge',
                          cardId: item.id,
                          mergeMethod: activeMergeMethod,
                        })
                      }
                      {...stylex.props(styles.primaryPill)}
                    >
                      {t('inbox.bot.markMergedDone', 'Mark resolved (merged)')}
                    </button>
                  ) : livePrLifecycle === 'closed' ? (
                    <button
                      ref={primaryRef}
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void runAction(item, {
                          kind: 'dismiss',
                          cardId: item.id,
                          reason: 'Pull request is closed on GitHub.',
                        })
                      }
                      {...stylex.props(styles.primaryPill)}
                    >
                      {t('inbox.bot.dismiss', 'Dismiss')}
                    </button>
                  ) : (
                    <div {...stylex.props(styles.primarySplitPill)}>
                      <button
                        ref={primaryRef}
                        type="button"
                        disabled={busy || livePrLifecycle === 'draft'}
                        onClick={() =>
                          void runAction(item, {
                            kind: 'approve_merge',
                            cardId: item.id,
                            mergeMethod: activeMergeMethod,
                          })
                        }
                        {...stylex.props(styles.primarySplitMain)}
                      >
                        {busy
                          ? t('inbox.bot.mergingPr', 'Merging…')
                          : mergeMethodLabel(activeMergeMethod)}
                      </button>
                      <Menu.Root>
                        <Menu.Trigger
                          render={
                            <button
                              type="button"
                              disabled={busy || livePrLifecycle === 'draft'}
                              aria-label={t('inbox.bot.chooseMergeMethod', 'Choose merge method')}
                              {...stylex.props(styles.primarySplitCaret)}
                            />
                          }
                        >
                          <ChevronDown size={13} aria-hidden="true" />
                        </Menu.Trigger>
                        <Menu.Content align="end">
                          {(['squash', 'merge', 'rebase'] as const).map((method) => (
                            <Menu.Item
                              key={method}
                              onClick={() =>
                                setMergeMethodByCard((prev) => ({ ...prev, [item.id]: method }))
                              }
                            >
                              {mergeMethodLabel(method)}
                            </Menu.Item>
                          ))}
                        </Menu.Content>
                      </Menu.Root>
                    </div>
                  )
                ) : null}

                {(isDeferred || isResolvedBucket) && prUrl ? (
                  <button
                    type="button"
                    onClick={() => {
                      const parsed = parseGitHubReferenceUrl(prUrl);
                      if (onOpenPr && parsed?.kind === 'pull') {
                        const opened = onOpenPr(item.sourceSessionId as SessionId, {
                          repoFullName: `${parsed.owner}/${parsed.repo}`,
                          number: parsed.number,
                          url: prUrl,
                        });
                        if (opened !== false) {
                          closeDeck();
                          return;
                        }
                      }
                      void openExternalUrl(prUrl);
                    }}
                    {...stylex.props(styles.secondaryPill)}
                  >
                    <span>{t('inbox.bot.openPr', 'View PR')}</span>
                  </button>
                ) : null}
              </footer>
            </motion.section>
          </div>
        ) : null}
      </AnimatePresence>

      {docSubject && item ? (
        <Dialog.Root open={docPreviewOpen} onOpenChange={setDocPreviewOpen}>
          <Dialog.Content xstyle={styles.docDialog} padding="none" gap="none">
            <Dialog.Header>
              <Dialog.Title>{docSubject.filename || item.title}</Dialog.Title>
            </Dialog.Header>
            <div {...stylex.props(styles.docDialogBody)}>
              <MarkdownRenderer
                text={item.details || item.summary || ''}
                headingAnchors
                allowImages={false}
              />
            </div>
          </Dialog.Content>
        </Dialog.Root>
      ) : null}
    </>
  );
}
