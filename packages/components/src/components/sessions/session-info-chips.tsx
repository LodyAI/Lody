import { colors, shadow as uiShadow } from '@lody/ui/tokens/colors.stylex';
import { control, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import * as stylex from '@stylexjs/stylex';
import { Spinner } from '@lody/ui/spinner';
import { formatAutoDeliveryDisabledReason } from '@/components/sessions/session-auto-delivery';
import { toast } from '@/lib/toast';
import {
  AlarmClock,
  ArrowUpRight,
  CalendarClock,
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleMinus,
  CircleSlash,
  CircleX,
  Clock,
  Folder,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestDraft,
  Github,
  MoreHorizontal,
  Pause,
  Play,
  Rocket,
  Target,
  Wrench,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  formatPullRequestNumber,
  getSessionPullRequestLegacyFields,
  hasWorkspaceChanges,
  isSessionGoalCleared,
  isSessionGoalResumable,
  parsePullRequestUrl,
  pullRequestShortLabel,
  sanitizeGoalObjective,
  type GitHostKind,
  type GitHubCheckRun,
  type GitHubMergeMethod,
  type LineChange,
  type MachineId,
  type PendingScheduledTask,
  type PrDisplayStatus,
  type SessionGoalCommand,
  type SessionGoalMessage,
  type SessionPullRequestCiState,
  type SessionPullRequestView,
} from '@lody/shared';
import { cn } from '@lody/views/lib/cn';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { useWindowClipboard } from '@/lib/popup-window-context';
import { getGoalStatusPresentation } from '@/lib/session-goal-status';
import { formatDurationCompact, getDurationUnitLabels } from '@/lib/format-duration';
import { INFO_BAR_PROSE_CLASS, INFO_BAR_TEXT_CLASS } from './info-bar-type';
import { ClusterChip, StageChip } from './info-chip';
import { WorktreeIcon } from '@/components/icons/worktree-icon';
import { Tooltip } from '@lody/ui/tooltip';
import { Popover } from '@lody/ui/popover';
import { Menu } from '@/ui/menu';
import { GoalActionButton, formatTokensCompact } from './session-goal-banner';
import { ScheduledTaskList, useResolvedScheduledTasks } from './scheduled-tasks-panel';
import {
  describeScheduleState,
  describeTrigger,
  formatUpcoming,
} from '../schedules/schedule-format';
import type { SessionAssociatedSchedule } from './session-associated-schedules';
import { SessionPrIcon } from '@/components/sidebar-row-shared';
import type { PullRequestBadgeMeta } from './pull-request-badge';
import { resolveGitHostPresentationFromUrl } from '@/lib/git-host-presentation';
import { useSessionStatusPresentation, type SessionStatusStripState } from './session-status-strip';
import {
  PrMergeMethodLabel,
  PrMergeMethodRadioGroup,
  type PrMergeButtonMode,
} from './pr-merge-button';
import type { SessionInfoBarAutoDeliveryDisabledReason } from './session-info-action-state';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeDuration,
  themeEasing,
  themeFontWeight,
  themeRadius,
  themeSpace,
  themeShadow,
} from '../../style/theme-scale.stylex';

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';

const ACTION_WIDTH_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const ACTION_WIDTH_DURATION_MS = 180;

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

const styles = stylex.create({
  textMuted: { color: 'hsl(var(--muted-foreground) / 1)' },
  textWarning: { color: 'hsl(var(--status-warning) / 1)' },
  ciPopover: {
    boxShadow: themeShadow.xl,
    width: 'calc(var(--spacing) * 96)',
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 60%, transparent)',
  },
  /* ── Goal popover ─────────────────────────────────────────────────── */
  goalPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[2],
    padding: themeSpace[3],
  },
  goalHeaderRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
  },
  goalGlyph: {
    width: themeSpace[4],
    height: themeSpace[4],
    flexShrink: 0,
  },
  goalLabel: { fontWeight: themeFontWeight.medium },
  goalMetrics: {
    marginLeft: 'auto',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[2],
    color: themeColors.mutedForeground,
  },
  goalMetric: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: themeSpace[1],
    fontVariantNumeric: 'tabular-nums',
    lineHeight: 1,
  },
  goalClock: {
    position: 'relative',
    top: '-1px',
    width: themeSpace[3],
    height: themeSpace[3],
  },
  goalMetricValue: { fontVariantNumeric: 'tabular-nums' },
  goalObjective: {
    maxHeight: '12rem',
    overflowY: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
    color: themeColors.foreground,
  },
  goalActions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: themeSpace[1.5],
  },
  dismissGlyph: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
  },

  /* ── Schedule popover ─────────────────────────────────────────────── */
  schedulePanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[1.5],
    padding: themeSpace[3],
  },
  scheduleHeaderRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
  },
  scheduleGlyph: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: themeColors.primary,
  },
  scheduleTitle: {
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
  },
  scheduleSummary: { color: themeColors.mutedForeground },
  associatedScheduleList: {
    display: 'flex',
    maxHeight: '14rem',
    flexDirection: 'column',
    gap: themeSpace[1],
    overflowY: 'auto',
  },
  associatedScheduleRow: {
    display: 'flex',
    width: '100%',
    alignItems: 'flex-start',
    gap: themeSpace[2],
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[1.5],
    paddingBlock: themeSpace[1.5],
    textAlign: 'left',
  },
  associatedScheduleButton: {
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': 'hsl(var(--muted-foreground) / 0.1)' },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  associatedScheduleBody: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    flexDirection: 'column',
    gap: themeSpace[0.5],
  },
  associatedScheduleTitle: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
  },
  associatedScheduleMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: themeSpace[1],
    rowGap: themeSpace[0.5],
    color: themeColors.mutedForeground,
  },
  associatedScheduleStatus: {
    color: themeColors.mutedForeground,
  },
  associatedScheduleOpenGlyph: {
    marginTop: '2px',
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: 'hsl(var(--muted-foreground) / 0.7)',
  },
  scheduleSeparator: {
    height: '1px',
    width: '100%',
    backgroundColor: 'hsl(var(--border) / 0.6)',
  },

  /* ── Context chip actions ─────────────────────────────────────────── */
  actionsShell: {
    display: 'flex',
    height: themeSpace[5],
    minWidth: themeSpace[12],
    flexShrink: 8,
    alignItems: 'center',
    overflow: 'hidden',
    borderRadius: themeRadius.md,
    backgroundColor: {
      default: 'hsl(var(--foreground) / 0.05)',
      ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 8%, transparent)',
    },
  },
  actionButton: {
    display: 'inline-grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    alignItems: 'center',
    justifyItems: 'center',
    height: themeSpace[5],
    minWidth: 0,
    flexShrink: 1,
    overflow: 'hidden',
    userSelect: 'none',
    paddingInline: themeSpace[1.5],
    paddingBlock: 0,
    fontWeight: themeFontWeight.medium,
    cursor: { default: 'pointer', ':disabled': 'default' },
    color: {
      default: themeColors.mutedForeground,
      ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 80%, transparent)',
      ':focus-visible': themeColors.foreground,
      ':focus-visible:where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 80%, transparent)',
      '@media (hover: hover)': { ':enabled:hover': 'hsl(var(--foreground) / 1)' },
    },
    backgroundColor: {
      default: 'transparent',
      ':focus-visible': 'hsl(var(--foreground) / 0.05)',
      ':focus-visible:where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 8%, transparent)',
      '@media (hover: hover)': {
        ':enabled:hover': 'color-mix(in oklab, hsl(var(--foreground) / 1) 5%, transparent)',
        ':enabled:hover:where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
          'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 8%, transparent)',
      },
    },
    // The old Tailwind `focus:ring-*` (and its `focus-visible:` twin) painted
    // nothing — the app forces Tailwind's own ring transparent — but it still
    // declared a `box-shadow`, and a utility-layer shadow beats the base
    // layer's inset focus ring. So the chip showed NO focus indicator at all.
    // Keep it that way.
    boxShadow: { default: null, ':focus-visible': 'none' },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke, width',
    transitionDuration: {
      default: `${ACTION_WIDTH_DURATION_MS}ms`,
      [REDUCED_MOTION]: '0ms',
    },
    transitionTimingFunction: ACTION_WIDTH_EASE,
  },
  actionButtonDisabled: {
    opacity: control.disabledOpacity,
  },
  actionLabelSlot: {
    gridRowStart: 1,
    gridColumnStart: 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 0,
    maxWidth: '100%',
    opacity: 1,
    transitionProperty: 'opacity',
    transitionDuration: {
      default: '160ms',
      [REDUCED_MOTION]: '0ms',
    },
    transitionTimingFunction: ACTION_WIDTH_EASE,
  },
  actionLabelHidden: {
    opacity: 0,
    pointerEvents: 'none',
    transitionDuration: {
      default: '110ms',
      [REDUCED_MOTION]: '0ms',
    },
  },
  actionSpinnerSlot: {
    gridRowStart: 1,
    gridColumnStart: 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    pointerEvents: 'none',
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: {
      default: '110ms',
      [REDUCED_MOTION]: '0ms',
    },
    transitionTimingFunction: 'ease-out',
  },
  actionSpinnerVisible: {
    opacity: 1,
    transitionDuration: {
      default: '150ms',
      [REDUCED_MOTION]: '0ms',
    },
    transitionDelay: {
      default: '40ms',
      [REDUCED_MOTION]: '0ms',
    },
    transitionTimingFunction: ACTION_WIDTH_EASE,
  },
  actionLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  overflowButton: {
    position: 'relative',
    display: 'flex',
    width: themeSpace[5],
    height: themeSpace[5],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    cursor: { default: 'pointer', ':disabled': 'default' },
    color: 'hsl(var(--muted-foreground) / 0.75)',
    backgroundColor: {
      default: 'transparent',
      ':focus-visible': 'hsl(var(--foreground) / 0.05)',
      ':focus-visible:where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 8%, transparent)',
      '@media (hover: hover)': {
        ':enabled:hover': 'hsl(var(--foreground) / 0.05)',
        ':enabled:hover:where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
          'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 8%, transparent)',
      },
    },
    // Same as the action chip above: the old Tailwind `focus:ring-*` erased
    // the base layer's inset focus ring, so the button showed NO focus
    // indicator. Keep it that way.
    boxShadow: { default: null, ':focus-visible': 'none' },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
    '::before': {
      content: '""',
      position: 'absolute',
      left: 0,
      height: themeSpace[3],
      width: '1px',
      backgroundColor: {
        default: 'hsl(var(--foreground) / 0.1)',
        ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
          'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 15%, transparent)',
      },
    },
    '@media (hover: hover)': {
      ':enabled:hover': {
        color: themeColors.foreground,
      },
    },
    ':focus-visible': { color: themeColors.foreground },
    ':disabled': { opacity: control.disabledOpacity },
  },
  overflowGlyph: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
  },
  standaloneMoreButton: {
    position: 'relative',
    display: 'inline-flex',
    height: themeSpace[5],
    width: themeSpace[6],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.md,
    color: 'hsl(var(--muted-foreground) / 0.85)',
    backgroundColor: {
      default: 'transparent',
      ':focus-visible': 'hsl(var(--foreground) / 0.06)',
      '@media (hover: hover)': {
        ':hover': 'hsl(var(--foreground) / 0.06)',
        ':hover:where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
          'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 12%, transparent)',
      },
    },
    boxShadow: { default: null, ':focus-visible': 'none' },
    transitionProperty: 'color, background-color',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
    '@media (hover: hover)': {
      ':hover': {
        color: themeColors.foreground,
      },
    },
    ':focus-visible': { color: themeColors.foreground },
  },
  activeDot: {
    position: 'absolute',
    top: '3px',
    right: '3px',
    width: '5px',
    height: '5px',
    borderRadius: themeRadius.full,
    backgroundColor: themeColors.statusSuccess,
    pointerEvents: 'none',
  },
  autoDeliveryMenuIcon: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    color: themeColors.mutedForeground,
  },
  autoDeliveryMenuIconActive: {
    color: themeColors.statusSuccess,
  },
  autoDeliveryActivePill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: themeSpace[1],
    paddingInline: themeSpace[1.5],
    paddingBlock: '1px',
    borderRadius: themeRadius.full,
    fontSize: text.captionSize,
    fontWeight: themeFontWeight.medium,
    backgroundColor: 'color-mix(in oklab, var(--color-emerald-500, #10b981) 12%, transparent)',
    color: {
      default: 'var(--color-emerald-600, oklch(59.6% 0.145 163.225))',
      ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        'var(--color-emerald-400, oklch(76.5% 0.177 163.223))',
    },
  },
  autoDeliveryActiveDot: {
    width: '5px',
    height: '5px',
    borderRadius: themeRadius.full,
    backgroundColor: themeColors.statusSuccess,
  },
  autoDeliveryHint: {
    fontSize: text.captionSize,
    color: themeColors.mutedForeground,
  },

  /* ── Workspace-location control ───────────────────────────────────── */
  locationGlyph: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
  },
  locationButton: {
    // -mr-1 cancels the stage's icon→summary gap so the glyph sits close to
    // the repo/branch text (a lone icon otherwise floats).
    marginRight: `calc(-1 * ${themeSpace[1]})`,
    display: 'flex',
    height: themeSpace[6],
    flexShrink: 0,
    userSelect: 'none',
    alignItems: 'center',
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[1],
    color: themeColors.mutedForeground,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': 'hsl(var(--muted-foreground) / 0.1)' },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
    '@media (hover: hover)': {
      ':hover': { color: themeColors.foreground },
    },
  },
  locationStatic: {
    display: 'flex',
    height: themeSpace[6],
    flexShrink: 0,
    userSelect: 'none',
    alignItems: 'center',
    paddingInline: themeSpace[1],
    color: themeColors.mutedForeground,
  },
  tooltipLabel: {
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
  },
  tooltipHint: {
    marginLeft: themeSpace[1.5],
    color: themeColors.mutedForeground,
  },

  /* ── Context chip summary ─────────────────────────────────────────── */
  prCiGroup: {
    display: 'flex',
    height: themeSpace[6],
    flexShrink: 0,
    alignItems: 'center',
    gap: '1px',
    borderRadius: themeRadius.md,
    padding: themeSpace[0.5],
    backgroundColor: 'hsl(var(--foreground) / 0.06)',
  },
  prCiCellInset: {
    height: themeSpace[5],
    borderRadius: themeRadius.sm,
    paddingInline: themeSpace[1.5],
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': 'hsl(var(--foreground) / 0.08)' },
    },
  },
  prCiCellOpen: { backgroundColor: 'hsl(var(--foreground) / 0.08)' },
  prButton: {
    display: 'flex',
    height: themeSpace[5],
    flexShrink: 0,
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[1],
    borderRadius: themeRadius.sm,
    paddingInline: themeSpace[1.5],
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': 'hsl(var(--foreground) / 0.08)' },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  prStatic: {
    display: 'flex',
    height: themeSpace[5],
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[1],
    paddingInline: themeSpace[1.5],
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
  },
  prIconCompact: {
    display: { default: 'inline-flex', '@container (min-width: 420px)': 'none' },
    alignItems: 'center',
  },
  prIconExpanded: {
    display: { default: 'none', '@container (min-width: 420px)': 'inline-flex' },
    alignItems: 'center',
  },
  chipValue: {
    display: { default: 'none', '@container (min-width: 420px)': 'inline' },
    flexShrink: 0,
    fontVariantNumeric: 'tabular-nums',
  },
  summaryRow: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'center',
    gap: themeSpace[2],
    fontWeight: themeFontWeight.normal,
  },
  projectName: {
    minWidth: 0,
    flexShrink: 2,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: themeColors.mutedForeground,
  },
  branchButton: {
    marginLeft: `calc(-1 * ${themeSpace[1]})`,
    marginRight: `calc(-1 * ${themeSpace[1]})`,
    display: 'flex',
    height: themeSpace[6],
    minWidth: 0,
    flexShrink: 1,
    alignItems: 'center',
    gap: themeSpace[1],
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[1],
    color: themeColors.reading,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': 'hsl(var(--muted-foreground) / 0.1)' },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  // When branchButton leads summaryRow (no preceding projectName), zeroing
  // marginLeft keeps its left padding and rounded corners inside StageChip's
  // overflow-hidden summaryText container.
  branchButtonLeading: { marginLeft: 0 },
  branchGlyph: {
    display: { default: 'none', '@container (min-width: 480px)': 'block' },
    width: themeSpace[3],
    height: themeSpace[3],
    flexShrink: 0,
    color: themeColors.mutedForeground,
  },
  branchName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  diffChip: {
    display: 'flex',
    height: themeSpace[5],
    minWidth: 0,
    flexShrink: 1,
    alignItems: 'center',
    gap: themeSpace[1.5],
    overflow: 'hidden',
    borderRadius: themeRadius.md,
    backgroundColor: {
      default: 'hsl(var(--foreground) / 0.06)',
      '@media (hover: hover)': {
        ':enabled:hover': 'color-mix(in oklab, hsl(var(--foreground) / 1) 10%, transparent)',
      },
    },
    paddingInline: themeSpace[1.5],
    fontWeight: themeFontWeight.medium,
    fontVariantNumeric: 'tabular-nums',
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
    ':disabled': { pointerEvents: 'none' },
  },
  diffAdded: { color: themeColors.githubAddition },
  diffRemoved: { color: themeColors.githubDeletion },
  ciSlot: {
    display: { default: 'none', '@container (min-width: 420px)': 'contents' },
  },

  /* ── CI popover ───────────────────────────────────────────────────── */
  ciPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[1.5],
    padding: themeSpace[3],
  },
  ciHeaderRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
  },
  ciOverall: { fontWeight: themeFontWeight.medium },
  ciCount: { color: themeColors.mutedForeground, fontVariantNumeric: 'tabular-nums' },
  ciNotice: { color: themeColors.mutedForeground, lineHeight: 1.35 },
  ciNoticeDivided: {
    paddingBottom: themeSpace[1.5],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'hsl(var(--border) / 0.6)',
  },
  ciList: {
    display: 'flex',
    maxHeight: '14rem',
    flexDirection: 'column',
    overflowY: 'auto',
  },
  ciRunGlyph: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
  },
  ciRunName: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: themeColors.foreground,
  },
  ciRunDuration: {
    flexShrink: 0,
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.mutedForeground,
  },
  ciRunRow: {
    display: 'flex',
    width: '100%',
    alignItems: 'center',
    gap: themeSpace[2],
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[1.5],
    paddingBlock: themeSpace[1],
    textAlign: 'left',
  },
  ciRunButton: {
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': 'hsl(var(--muted-foreground) / 0.1)' },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  ciPillButton: {
    display: 'flex',
    height: themeSpace[6],
    flexShrink: 0,
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[1],
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[1],
    color: themeColors.mutedForeground,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': 'hsl(var(--muted-foreground) / 0.1)' },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  ciPillOpen: { backgroundColor: 'hsl(var(--muted-foreground) / 0.1)' },
  ciPillCount: { fontVariantNumeric: 'tabular-nums' },

  /* CI run tones. */
  ciSuccess: { color: themeColors.statusSuccess },
  ciUnknown: { color: 'hsl(var(--muted-foreground))' },
  ciFailure: { color: themeColors.destructive },
  ciRunning: { color: themeColors.statusWarning },
  ciQueued: { color: themeColors.mutedForeground },
  ciSkipped: { color: 'hsl(var(--muted-foreground) / 0.7)' },
});
import {
  SessionPullRequestLinksPanel,
  type SessionPullRequestLinksProps,
} from './session-pr-links';

/**
 * Shared contract: the bar renders each item either collapsed in the cluster
 * (`mode: 'cluster'`, click promotes) or as THE active item on the stage
 * (`mode: 'stage'`, icon is an inert marker / summary opens detail).
 */
export type InfoBarItemMode = { mode: 'cluster'; onPromote: () => void } | { mode: 'stage' };

/* ── Status (offline / removed) ──────────────────────────────────────── */

export function ScheduleSourceChip({
  title,
  onOpen,
  ...itemMode
}: { title: string; onOpen?: (() => void) | undefined } & InfoBarItemMode) {
  const { t } = useTranslation();
  const label = title.trim() || t('schedules.source', 'Scheduled task');

  if (itemMode.mode === 'cluster') {
    return (
      <ClusterChip
        icon={Clock}
        label={label}
        textClassName={stylex.props(styles.textMuted).className}
        onPromote={itemMode.onPromote}
      />
    );
  }

  return (
    <StageChip
      icon={Clock}
      label={label}
      textClassName={stylex.props(styles.textMuted).className}
      summary={label}
      {...(onOpen ? { detail: { kind: 'action', onAction: onOpen, ariaLabel: label } } : {})}
    />
  );
}

export function StatusChip({
  state,
  onWakeCloudMachine,
  ...itemMode
}: {
  state: SessionStatusStripState;
  onWakeCloudMachine?: (machineId: MachineId) => Promise<void> | void;
} & InfoBarItemMode) {
  const presentation = useSessionStatusPresentation(state, { onWakeCloudMachine });
  if (!presentation) return null;
  const { Icon, text, warning, action } = presentation;
  const textClassName = stylex.props(warning ? styles.textWarning : styles.textMuted).className;

  if (itemMode.mode === 'cluster') {
    return (
      <ClusterChip
        icon={Icon}
        label={text}
        textClassName={textClassName}
        onPromote={itemMode.onPromote}
      />
    );
  }
  return (
    <StageChip
      icon={Icon}
      label={text}
      textClassName={textClassName}
      summary={text}
      trailing={
        action ? (
          <Button
            type="button"
            variant="secondary"
            size="mini"
            disabled={action.disabled}
            aria-label={action.ariaLabel}
            onClick={action.onClick}
          >
            {action.pending ? <Spinner size="small" /> : null}
            {action.label}
          </Button>
        ) : null
      }
    />
  );
}

/* ── Goal ────────────────────────────────────────────────────────────── */

export type GoalChipCommandHandler = (
  command: SessionGoalCommand,
  goal: SessionGoalMessage
) => void;

/**
 * Goal item. Cluster = a Target icon tinted by goal status (pulsing while
 * active); stage = "status · objective" with the detail popover carrying the
 * full objective, usage metrics, and Pause / Resume / Clear / Dismiss (this
 * replaces the old sticky top banner). A terminal/cleared goal keeps its
 * chip until dismissed.
 */
export function GoalChip({
  goal,
  commands,
  pendingCommand,
  onGoalCommand,
  onDismiss,
  ...itemMode
}: {
  goal: SessionGoalMessage;
  /** Commands the current session transport can safely dispatch. */
  commands?: readonly SessionGoalCommand[];
  pendingCommand?: SessionGoalCommand | null;
  onGoalCommand?: GoalChipCommandHandler;
  onDismiss?: (goal: SessionGoalMessage) => void;
} & InfoBarItemMode) {
  const { t } = useTranslation();
  const objective = sanitizeGoalObjective(goal.objective);
  if (!objective) return null;

  const meta = getGoalStatusPresentation(goal.status);
  const statusLabel = t(meta.labelKey, meta.fallbackLabel);
  const label = `${t('sessions.goal.banner.label', 'Goal')} · ${statusLabel}`;

  if (itemMode.mode === 'cluster') {
    // Neutral inline chrome — color is reserved for genuine status (CI, diff);
    // goal state reads from the popover, not an ambient tint or motion.
    return <ClusterChip icon={Target} label={label} onPromote={itemMode.onPromote} />;
  }

  const isPending = pendingCommand != null;
  const isCleared = isSessionGoalCleared(goal);
  const showPause =
    goal.status === 'active' && commands?.includes('pause') === true && onGoalCommand != null;
  const showResume =
    isSessionGoalResumable(goal) && commands?.includes('resume') === true && onGoalCommand != null;
  const showClear = !isCleared && commands?.includes('clear') === true && onGoalCommand != null;
  const showDismiss = isCleared && onDismiss != null;

  const durationUnitLabels = getDurationUnitLabels(t);
  const timeUsedMs = Math.max(0, Math.floor((goal.timeUsedSeconds ?? 0) * 1000));
  const timeLabel = timeUsedMs > 0 ? formatDurationCompact(timeUsedMs, durationUnitLabels) : '';
  const tokensUsed = Math.max(0, Math.floor(goal.tokensUsed ?? 0));
  const tokenBudget =
    typeof goal.tokenBudget === 'number' && goal.tokenBudget > 0
      ? Math.floor(goal.tokenBudget)
      : null;
  const showTokens = tokensUsed > 0 || tokenBudget != null;
  const tokensLabel = showTokens
    ? tokenBudget != null
      ? t('sessions.goal.metrics.tokensValueWithBudget', 'tokens: {{used}} / {{budget}}', {
          used: formatTokensCompact(tokensUsed),
          budget: formatTokensCompact(tokenBudget),
        })
      : t('sessions.goal.metrics.tokensValue', 'tokens: {{used}}', {
          used: formatTokensCompact(tokensUsed),
        })
    : '';

  const triggerCommand = (command: SessionGoalCommand) => {
    if (isPending) return;
    onGoalCommand?.(command, goal);
  };

  return (
    <StageChip
      icon={Target}
      label={label}
      summary={`${statusLabel} · ${objective}`}
      detail={{
        kind: 'popover',
        ariaLabel: t('sessions.goal.banner.label', 'Goal'),
        content: (
          <div className={cn(stylex.props(styles.goalPanel).className, INFO_BAR_TEXT_CLASS)}>
            <div {...stylex.props(styles.goalHeaderRow)}>
              <Target {...stylex.props(styles.goalGlyph, meta.textStyle)} aria-hidden="true" />
              <span {...stylex.props(styles.goalLabel, meta.textStyle)}>
                {t('sessions.goal.banner.label', 'Goal')}
              </span>
              <span {...stylex.props(styles.goalLabel, meta.textStyle)}>{statusLabel}</span>
              <span {...stylex.props(styles.goalMetrics)}>
                {timeLabel ? (
                  <span
                    {...stylex.props(styles.goalMetric)}
                    title={t('sessions.goal.metrics.elapsed', 'Elapsed time')}
                  >
                    <Clock {...stylex.props(styles.goalClock)} aria-hidden="true" />
                    <span>{timeLabel}</span>
                  </span>
                ) : null}
                {tokensLabel ? (
                  <span {...stylex.props(styles.goalMetricValue)}>{tokensLabel}</span>
                ) : null}
              </span>
            </div>
            <p
              className={cn(
                stylex.props(styles.goalObjective).className,
                'scrollbar-pro',
                INFO_BAR_PROSE_CLASS
              )}
            >
              {objective}
            </p>
            {showPause || showResume || showClear || showDismiss ? (
              <div {...stylex.props(styles.goalActions)}>
                {showPause ? (
                  <GoalActionButton
                    icon={Pause}
                    label={t('sessions.goal.actions.pause', 'Pause')}
                    onClick={() => triggerCommand('pause')}
                    disabled={isPending}
                    loading={pendingCommand === 'pause'}
                  />
                ) : null}
                {showResume ? (
                  <GoalActionButton
                    icon={Play}
                    label={t('sessions.goal.actions.resume', 'Resume')}
                    onClick={() => triggerCommand('resume')}
                    disabled={isPending}
                    loading={pendingCommand === 'resume'}
                    tone="success"
                  />
                ) : null}
                {showClear ? (
                  <GoalActionButton
                    icon={X}
                    label={t('sessions.goal.actions.clear', 'Clear')}
                    onClick={() => triggerCommand('clear')}
                    disabled={isPending}
                    loading={pendingCommand === 'clear'}
                    tone="danger"
                  />
                ) : null}
                {showDismiss ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="small"
                    icon
                    onClick={() => onDismiss?.(goal)}
                    aria-label={t('sessions.goal.actions.dismiss', 'Dismiss goal banner')}
                    title={t('sessions.goal.actions.dismiss', 'Dismiss goal banner')}
                  >
                    <X {...stylex.props(styles.dismissGlyph)} aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ),
      }}
    />
  );
}

/* ── Scheduled tasks ─────────────────────────────────────────────────── */

/** "12m" / "45s" / "3h" / "2d" — the schedule chip's persistent glanceable value. */
function formatCompactCountdown(
  diffMs: number,
  t: (key: string, fallback: string) => string
): string {
  if (diffMs <= 5_000) return t('sessions.scheduledTasks.firingShort', 'now');
  const seconds = Math.round(diffMs / 1000);
  if (seconds < 60) return `${seconds}${t('time.unitShort.second', 's')}`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}${t('time.unitShort.minute', 'm')}`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}${t('time.unitShort.hour', 'h')}`;
  const days = Math.round(hours / 24);
  return `${days}${t('time.unitShort.day', 'd')}`;
}

const EMPTY_ASSOCIATED_SCHEDULES: readonly SessionAssociatedSchedule[] = [];

/**
 * Scheduled-tasks item. Both modes keep the countdown to the soonest fire as
 * the icon's short value (its glanceable core); the stage adds the heading +
 * soonest summary, with the full task list in the detail popover.
 */
export function ScheduleChip({
  tasks,
  associatedSchedules,
  ...itemMode
}: {
  tasks?: readonly PendingScheduledTask[];
  associatedSchedules?: readonly SessionAssociatedSchedule[];
} & InfoBarItemMode) {
  const { t, i18n } = useTranslation();
  const associated = associatedSchedules ?? EMPTY_ASSOCIATED_SCHEDULES;
  const associatedFireTimes = useMemo(
    () => associated.map((item) => (item.queueState === 'blocked' ? undefined : item.nextRunAt)),
    [associated]
  );
  const { rows, nowMs } = useResolvedScheduledTasks(tasks, associatedFireTimes);
  if (rows.length === 0 && associated.length === 0) return null;

  const Icon = associated.length > 0 && rows.length === 0 ? CalendarClock : AlarmClock;
  const totalCount = rows.length + associated.length;
  const soonestRow = rows[0];
  const soonestAssociated = associated.find(
    (item) =>
      item.queueState !== 'blocked' &&
      item.nextRunAt !== undefined &&
      Number.isFinite(item.nextRunAt)
  );
  let soonestMs: number | undefined;
  if (soonestRow?.fireMs !== undefined) soonestMs = soonestRow.fireMs;
  if (
    soonestAssociated?.nextRunAt !== undefined &&
    (soonestMs === undefined || soonestAssociated.nextRunAt < soonestMs)
  ) {
    soonestMs = soonestAssociated.nextRunAt;
  }
  const value =
    soonestMs !== undefined ? formatCompactCountdown(soonestMs - nowMs, t) : String(totalCount);

  const describeAttentionState = (item: SessionAssociatedSchedule) =>
    item.queueState
      ? describeScheduleState(
          t,
          { enabled: true, trigger: item.trigger },
          {
            queueState: item.queueState,
            blockedCode: item.blockedCode,
            nextScheduledAt: item.nextRunAt,
          },
          { timeZone: item.timeZone, now: nowMs, locale: i18n.language }
        )
      : undefined;

  const taskHeading = t('sessions.scheduledTasks.heading');
  const taskSummary = t('sessions.scheduledTasks.summary', { count: rows.length });
  const associatedHeading = t('sessions.associatedSchedules.heading', 'Scheduled tasks');
  const countLabel = t('sessions.associatedSchedules.count', {
    count: totalCount,
    defaultValue: '{{count}} scheduled tasks',
  });

  const heading = associated.length > 0 ? associatedHeading : taskHeading;
  const popoverSummary = associated.length > 0 ? countLabel : taskSummary;

  let label: string;
  let stageSummary: string;
  if (associated.length === 0) {
    label = `${taskHeading} · ${taskSummary}`;
    stageSummary = `${taskHeading} · ${soonestRow?.task.summary ?? taskSummary}`;
  } else if (rows.length === 0) {
    const first = associated[0]!;
    const firstTitle = first.title.trim() || t('schedules.source', 'Scheduled task');
    const firstAttention = describeAttentionState(first);
    if (associated.length === 1) {
      const statusOrUpcoming =
        firstAttention?.label ??
        (first.nextRunAt !== undefined && Number.isFinite(first.nextRunAt)
          ? formatUpcoming(first.nextRunAt, first.timeZone, nowMs, i18n.language)
          : undefined);
      stageSummary = `${firstTitle}${statusOrUpcoming ? ` · ${statusOrUpcoming}` : ''}`;
      label = `${associatedHeading} · ${firstTitle}`;
    } else {
      const soonestLabel =
        soonestAssociated?.nextRunAt !== undefined
          ? formatUpcoming(
              soonestAssociated.nextRunAt,
              soonestAssociated.timeZone,
              nowMs,
              i18n.language
            )
          : firstAttention?.label;
      stageSummary = `${countLabel}${soonestLabel ? ` · ${soonestLabel}` : ''}`;
      label = `${associatedHeading} · ${countLabel}`;
    }
  } else {
    const rowIsSoonest =
      soonestRow?.fireMs !== undefined &&
      (soonestAssociated?.nextRunAt === undefined ||
        soonestRow.fireMs <= soonestAssociated.nextRunAt);
    let soonestDetail: string | undefined;
    if (rowIsSoonest) {
      soonestDetail =
        soonestRow.task.summary ?? formatCompactCountdown(soonestRow.fireMs! - nowMs, t);
    } else if (soonestAssociated?.nextRunAt !== undefined) {
      const title = soonestAssociated.title.trim() || t('schedules.source', 'Scheduled task');
      soonestDetail = `${title} · ${formatUpcoming(soonestAssociated.nextRunAt, soonestAssociated.timeZone, nowMs, i18n.language)}`;
    } else {
      soonestDetail = describeAttentionState(associated[0]!)?.label ?? soonestRow?.task.summary;
    }
    stageSummary = `${countLabel}${soonestDetail ? ` · ${soonestDetail}` : ''}`;
    label = `${associatedHeading} · ${countLabel}`;
  }

  if (itemMode.mode === 'cluster') {
    return <ClusterChip icon={Icon} label={label} value={value} onPromote={itemMode.onPromote} />;
  }

  const schedulePanelProps = stylex.props(styles.schedulePanel);
  const associatedListProps = stylex.props(styles.associatedScheduleList);

  return (
    <StageChip
      icon={Icon}
      label={label}
      value={value}
      summary={stageSummary}
      detail={{
        kind: 'popover',
        ariaLabel: heading,
        content: (close) => (
          <div
            {...schedulePanelProps}
            className={cn(schedulePanelProps.className, INFO_BAR_TEXT_CLASS)}
          >
            <div {...stylex.props(styles.scheduleHeaderRow)}>
              <Icon {...stylex.props(styles.scheduleGlyph)} aria-hidden="true" />
              <span {...stylex.props(styles.scheduleTitle)}>{heading}</span>
              <span {...stylex.props(styles.scheduleSummary)}>· {popoverSummary}</span>
            </div>
            {associated.length > 0 ? (
              <div
                {...associatedListProps}
                className={cn(associatedListProps.className, 'scrollbar-pro')}
              >
                {associated.map((item) => {
                  const itemTitle = item.title.trim() || t('schedules.source', 'Scheduled task');
                  const triggerText = describeTrigger(
                    item.trigger,
                    t,
                    i18n.language,
                    item.timeZone
                  );
                  const attentionState = describeAttentionState(item);
                  const showUpcoming =
                    item.trigger.kind !== 'once' &&
                    (!item.queueState || item.queueState === 'retrying') &&
                    item.nextRunAt !== undefined &&
                    Number.isFinite(item.nextRunAt);
                  const upcomingText = showUpcoming
                    ? t('schedules.status.runsAt', 'Runs {{time}}', {
                        time: formatUpcoming(item.nextRunAt!, item.timeZone, nowMs, i18n.language),
                      })
                    : undefined;
                  const rowInner = (
                    <>
                      <div {...stylex.props(styles.associatedScheduleBody)}>
                        <span {...stylex.props(styles.associatedScheduleTitle)}>{itemTitle}</span>
                        <div {...stylex.props(styles.associatedScheduleMeta)}>
                          <span>{triggerText}</span>
                          {upcomingText ? <span>· {upcomingText}</span> : null}
                        </div>
                        {attentionState ? (
                          <div
                            {...stylex.props(
                              styles.associatedScheduleStatus,
                              attentionState.tone === 'attention' && styles.textWarning
                            )}
                          >
                            {attentionState.label}
                            {attentionState.detail ? ` · ${attentionState.detail}` : ''}
                          </div>
                        ) : null}
                      </div>
                      {item.onOpen ? (
                        <ArrowUpRight
                          {...stylex.props(styles.associatedScheduleOpenGlyph)}
                          aria-hidden="true"
                        />
                      ) : null}
                    </>
                  );

                  if (item.onOpen) {
                    const open = item.onOpen;
                    return (
                      <button
                        key={item.scheduleId}
                        type="button"
                        aria-label={itemTitle}
                        onClick={() => {
                          close();
                          open();
                        }}
                        {...stylex.props(
                          styles.associatedScheduleRow,
                          styles.associatedScheduleButton
                        )}
                      >
                        {rowInner}
                      </button>
                    );
                  }
                  return (
                    <div key={item.scheduleId} {...stylex.props(styles.associatedScheduleRow)}>
                      {rowInner}
                    </div>
                  );
                })}
              </div>
            ) : null}
            {associated.length > 0 && rows.length > 0 ? (
              <div role="separator" {...stylex.props(styles.scheduleSeparator)} />
            ) : null}
            {rows.length > 0 ? <ScheduledTaskList rows={rows} nowMs={nowMs} /> : null}
          </div>
        ),
      }}
    />
  );
}

/* ── PR / repo context ───────────────────────────────────────────────── */

/**
 * The session's work context. Cluster = the PR status icon + "#1234" (the
 * icon alone conveys open/merged/closed — no state text); with no PR it
 * falls back to a branch icon. Stage adds project · branch · ±diff and the CI
 * verdict pill (only visible here, when the PR is expanded). Its controls are
 * intentionally separate: PR opens PR details, branch copies the branch name,
 * and ±diff opens All Changes.
 */
// 'worktree' / 'folder' are the on-disk layout of a LOCAL project. A GitHub
// project is always checked out as an isolated worktree, so its worktree-ness
// carries no information; 'github-worktree' surfaces the GitHub identity instead
// (a GitHub glyph rather than the redundant worktree mark), matching the sidebar
// where the worktree badge is suppressed for GitHub sessions.
export type WorkspaceLocationKind = 'worktree' | 'folder' | 'github-worktree';

export type ContextChipStandardAction = {
  kind?: 'action';
  id: string;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  /** Renders an in-place centered spinner while locking the button's width to `label`. */
  isPending?: boolean;
};

export type ContextChipMergeAction = {
  kind: 'merge';
  id: 'merge';
  method: GitHubMergeMethod;
  mode?: PrMergeButtonMode;
  isMerging?: boolean;
  disabled?: boolean;
  onMerge: (method: GitHubMergeMethod) => void | Promise<void>;
  onSelectMethod?: (method: GitHubMergeMethod) => void;
};

export type ContextChipAction = ContextChipStandardAction | ContextChipMergeAction;

export type ContextChipAutoDeliveryAction =
  | {
      disabledReason: SessionInfoBarAutoDeliveryDisabledReason;
      active: boolean;
    }
  | {
      disabledReason?: null;
      active: true;
      onOpen: () => void;
    }
  | {
      disabledReason?: null;
      active: false;
      hasOpenPr: boolean;
      provider?: GitHostKind;
      onOpen: () => void;
    };

function standardActionIcon(id: string) {
  switch (id) {
    case 'create-draft-pr':
      return GitPullRequestDraft;
    case 'commit-and-push':
      return GitCommitHorizontal;
    case 'fix-ci-errors':
      return Wrench;
    case 'resolve-conflicts':
    case 'create-pr':
      return GitPullRequestArrow;
    case 'ready-for-review':
      return Check;
    default:
      return undefined;
  }
}

function ContextOverflowMenu({
  trigger,
  primaryContent,
  autoDeliveryItem,
}: {
  trigger: ReactElement;
  primaryContent?: ReactNode;
  autoDeliveryItem: ReactNode;
}) {
  return (
    <Menu.Root>
      <Menu.Trigger render={trigger} />
      <Menu.Content side="top" align="end" sideOffset={6}>
        {primaryContent}
        {primaryContent && autoDeliveryItem ? <Menu.Separator /> : null}
        {autoDeliveryItem}
      </Menu.Content>
    </Menu.Root>
  );
}

function ContextChipActions({
  actions,
  autoDelivery,
}: {
  actions: readonly ContextChipAction[];
  autoDelivery?: ContextChipAutoDeliveryAction | null;
}) {
  const { t } = useTranslation();
  const [primaryAction, ...overflowActions] = actions;
  const moreActionsLabel = t('sessions.moreActions', 'More actions');

  const isPrimaryPending = primaryAction
    ? primaryAction.kind === 'merge'
      ? Boolean(primaryAction.isMerging)
      : Boolean(primaryAction.isPending)
    : false;
  const primaryTransitionKey = primaryAction
    ? primaryAction.kind === 'merge'
      ? `merge:${primaryAction.mode ?? 'merge'}:${primaryAction.method}`
      : `action:${primaryAction.id}:${primaryAction.label}`
    : null;

  const mainButtonRef = useRef<HTMLButtonElement>(null);
  const prevWidthRef = useRef<number | null>(null);
  const prevKeyRef = useRef<string | null>(null);

  const hasPrimaryAction = primaryTransitionKey !== null;
  useEffect(() => {
    const el = mainButtonRef.current;
    if (!el || !hasPrimaryAction || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      // Only refresh the idle baseline; mid-glide inline widths are owned by the transition.
      if (el.style.width !== '') return;
      const entry = entries[entries.length - 1];
      const width = entry?.borderBoxSize?.[0]?.inlineSize ?? el.getBoundingClientRect().width;
      if (width > 0) prevWidthRef.current = width;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasPrimaryAction]);

  useLayoutEffect(() => {
    const el = mainButtonRef.current;
    if (!el || primaryTransitionKey === null) {
      prevKeyRef.current = null;
      prevWidthRef.current = null;
      return;
    }

    const prevKey = prevKeyRef.current;
    const prevWidth = prevWidthRef.current;
    prevKeyRef.current = primaryTransitionKey;

    if (
      prevKey === null ||
      prevKey === primaryTransitionKey ||
      prevWidth === null ||
      prevWidth <= 0 ||
      prefersReducedMotion()
    ) {
      el.style.width = '';
      if (typeof ResizeObserver === 'undefined') {
        prevWidthRef.current = el.getBoundingClientRect().width;
      }
      return;
    }

    // Measure natural target width without transition, then glide smoothly from
    // the previous label's width so the trailing slot never snaps in one frame.
    el.style.transition = 'none';
    el.style.width = '';
    const targetWidth = el.getBoundingClientRect().width;

    if (targetWidth <= 0 || Math.abs(targetWidth - prevWidth) < 1) {
      el.style.transition = '';
      prevWidthRef.current = targetWidth;
      return;
    }

    el.style.width = `${prevWidth}px`;
    void el.offsetWidth;
    el.style.transition = '';
    el.style.width = `${targetWidth}px`;

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      el.style.width = '';
      prevWidthRef.current = targetWidth;
    };
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== el || event.propertyName !== 'width') return;
      finish();
      el.removeEventListener('transitionend', onTransitionEnd);
      window.clearTimeout(fallbackTimer);
    };
    const fallbackTimer = window.setTimeout(() => {
      finish();
      el.removeEventListener('transitionend', onTransitionEnd);
    }, ACTION_WIDTH_DURATION_MS + 40);
    el.addEventListener('transitionend', onTransitionEnd);

    return () => {
      window.clearTimeout(fallbackTimer);
      el.removeEventListener('transitionend', onTransitionEnd);
      if (!settled) {
        // Record the in-flight rendered width before clearing so a rapid
        // follow-up transition continues from the current visual edge.
        const currentWidth = el.getBoundingClientRect().width;
        if (currentWidth > 0) prevWidthRef.current = currentWidth;
      }
      el.style.width = '';
      el.style.transition = '';
    };
  }, [primaryTransitionKey]);

  const autoDeliveryReason =
    formatAutoDeliveryDisabledReason(autoDelivery?.disabledReason, t) ?? null;
  const autoDeliveryUnavailable = Boolean(autoDelivery?.disabledReason);
  const autoDeliveryEndContent = autoDelivery ? (
    autoDelivery.active ? (
      <span {...stylex.props(styles.autoDeliveryActivePill)}>
        <span aria-hidden="true" {...stylex.props(styles.autoDeliveryActiveDot)} />
        {t('sessions.autoDelivery.menuActive', 'Active')}
      </span>
    ) : !autoDelivery.disabledReason && !autoDelivery.hasOpenPr ? (
      <span {...stylex.props(styles.autoDeliveryHint)}>
        {autoDelivery.provider === 'gitlab'
          ? t('sessions.autoDelivery.menuNoMr', 'No MR')
          : t('sessions.autoDelivery.menuNoPr', 'No PR')}
      </span>
    ) : undefined
  ) : undefined;
  const autoDeliveryMenuItem = autoDelivery ? (
    <Menu.Item
      icon={
        <Rocket
          {...stylex.props(
            styles.autoDeliveryMenuIcon,
            autoDelivery.active && styles.autoDeliveryMenuIconActive
          )}
          aria-hidden="true"
        />
      }
      endContent={autoDeliveryEndContent}
      disabled={autoDeliveryUnavailable}
      title={autoDeliveryReason ?? undefined}
      aria-description={autoDeliveryReason ?? undefined}
      data-auto-delivery-menu-item={autoDelivery.active ? 'on' : 'off'}
      data-auto-delivery-disabled-reason={autoDelivery.disabledReason ?? undefined}
      onClick={() => {
        if (!autoDelivery.disabledReason) autoDelivery.onOpen();
      }}
    >
      {autoDelivery.active
        ? t('sessions.autoDelivery.title', 'Auto delivery')
        : t('sessions.autoDelivery.menuOpen', 'Auto delivery…')}
    </Menu.Item>
  ) : null;

  const activeDot = autoDelivery?.active ? (
    <span aria-hidden="true" {...stylex.props(styles.activeDot)} />
  ) : null;

  const overflowItems =
    overflowActions.length > 0 ? (
      <>
        {overflowActions.map((action) =>
          // Merge can be demoted out of the primary slot (unpublished work
          // outranks it) and must stay reachable rather than silently vanish.
          // Here it collapses to one item performing the already-selected
          // method; picking a different method remains the split button's
          // job, which is back as soon as merge leads again.
          action.kind === 'merge' ? (
            <Menu.Item
              key={action.id}
              icon={GitMerge}
              disabled={action.disabled || action.isMerging}
              onClick={() => void action.onMerge(action.method)}
            >
              {action.isMerging ? (
                t('sessions.prTab.merging', 'Merging…')
              ) : (
                <PrMergeMethodLabel method={action.method} mode={action.mode} />
              )}
            </Menu.Item>
          ) : (
            <Menu.Item
              key={action.id}
              icon={
                action.isPending ? (
                  <Spinner diameter="calc(var(--spacing) * 3.5)" label={null} />
                ) : (
                  standardActionIcon(action.id)
                )
              }
              disabled={action.disabled || action.isPending}
              onClick={action.onClick}
            >
              {action.label}
            </Menu.Item>
          )
        )}
      </>
    ) : null;

  if (!primaryAction) {
    if (!autoDeliveryMenuItem) return null;
    return (
      <ContextOverflowMenu
        trigger={
          <button
            type="button"
            aria-label={moreActionsLabel}
            title={moreActionsLabel}
            data-context-more-trigger=""
            {...stylex.props(styles.standaloneMoreButton)}
          >
            {activeDot}
            <MoreHorizontal {...stylex.props(styles.overflowGlyph)} aria-hidden="true" />
          </button>
        }
        autoDeliveryItem={autoDeliveryMenuItem}
      />
    );
  }

  const showMethodPicker = primaryAction.kind === 'merge' && primaryAction.mode !== 'merge-queue';
  const hasPrimaryMenuContent = showMethodPicker || Boolean(overflowItems);
  const hasOverflowMenu = hasPrimaryMenuContent || Boolean(autoDeliveryMenuItem);
  const triggerLabel = showMethodPicker
    ? t('sessions.prTab.chooseMergeMethod', 'Choose merge method')
    : moreActionsLabel;
  const primaryMenuContent = hasPrimaryMenuContent ? (
    <>
      {primaryAction.kind === 'merge' && showMethodPicker ? (
        <PrMergeMethodRadioGroup
          method={primaryAction.method}
          onSelectMethod={primaryAction.onSelectMethod}
          labeled={Boolean(autoDeliveryMenuItem || overflowItems)}
        />
      ) : null}
      {showMethodPicker && overflowItems ? <Menu.Separator /> : null}
      {overflowItems}
    </>
  ) : null;

  const isPrimaryDisabled =
    primaryAction.kind === 'merge'
      ? Boolean(primaryAction.disabled || primaryAction.isMerging || !primaryAction.onMerge)
      : Boolean(primaryAction.disabled || primaryAction.isPending);
  const isOverflowDisabled = Boolean(
    primaryAction.kind === 'merge' &&
    !autoDeliveryMenuItem &&
    !overflowItems &&
    (primaryAction.isMerging || !primaryAction.onSelectMethod)
  );

  const primaryLabel =
    primaryAction.kind === 'merge' ? (
      <PrMergeMethodLabel method={primaryAction.method} mode={primaryAction.mode} />
    ) : (
      primaryAction.label
    );

  return (
    <div
      data-pr-merge-control={primaryAction.kind === 'merge' ? '' : undefined}
      {...stylex.props(styles.actionsShell)}
    >
      <button
        ref={mainButtonRef}
        type="button"
        onClick={
          primaryAction.kind === 'merge'
            ? () => void primaryAction.onMerge(primaryAction.method)
            : primaryAction.onClick
        }
        disabled={isPrimaryDisabled}
        aria-busy={isPrimaryPending || undefined}
        title={primaryAction.kind === 'merge' ? undefined : primaryAction.label}
        className={cn(
          stylex.props(
            styles.actionButton,
            isPrimaryDisabled && !isPrimaryPending && styles.actionButtonDisabled
          ).className,
          INFO_BAR_TEXT_CLASS
        )}
      >
        <span
          {...stylex.props(styles.actionLabelSlot, isPrimaryPending && styles.actionLabelHidden)}
        >
          <span {...stylex.props(styles.actionLabel)}>{primaryLabel}</span>
        </span>
        <span
          aria-hidden="true"
          {...stylex.props(
            styles.actionSpinnerSlot,
            isPrimaryPending && styles.actionSpinnerVisible
          )}
        >
          {isPrimaryPending ? <Spinner diameter="calc(var(--spacing) * 3)" label={null} /> : null}
        </span>
      </button>
      {hasOverflowMenu ? (
        <ContextOverflowMenu
          trigger={
            <button
              type="button"
              disabled={isOverflowDisabled}
              aria-label={triggerLabel}
              title={triggerLabel}
              {...stylex.props(styles.overflowButton)}
            >
              {activeDot}
              <ChevronDown {...stylex.props(styles.overflowGlyph)} aria-hidden="true" />
            </button>
          }
          primaryContent={primaryMenuContent}
          autoDeliveryItem={autoDeliveryMenuItem}
        />
      ) : null}
    </div>
  );
}

/**
 * The workspace-location affordance inside the context chip: the worktree or
 * folder glyph rendered as a copy control. Hover shows a "Worktree"/"Folder"
 * tooltip that hints the click copies the path; clicking copies it and confirms
 * with a toast. With no resolvable path it degrades to a plain, non-interactive
 * glyph that still labels the mode on hover. Worktree and local-folder sessions
 * share this control so their leading icon behaves symmetrically.
 */
function LocationControl({
  kind,
  path,
  projectName,
  className,
}: {
  kind: WorkspaceLocationKind;
  path?: string | null;
  /** Shown as the tooltip title when the repo/folder name is omitted from the bar summary. */
  projectName?: string | null;
  className?: string;
}) {
  const { writeTextToClipboard } = useWindowClipboard();
  const { t } = useTranslation();
  const trimmedPath = path?.trim() || '';
  const trimmedProjectName = projectName?.trim() || '';
  const canCopy = trimmedPath.length > 0;
  const isGitHub = kind === 'github-worktree';
  const isFolder = kind === 'folder';

  // A GitHub session is always a worktree, so it leads with the GitHub identity
  // instead of the redundant worktree mark; the underlying path is still a
  // worktree checkout, so it copies the worktree path.
  const label = isGitHub
    ? t('sessions.infoBar.github', 'GitHub')
    : isFolder
      ? t('sessions.infoCard.folder', 'Folder')
      : t('sessions.infoCard.worktree', 'Worktree');
  const tooltipLabel = trimmedProjectName || label;
  const accessibleLabel = trimmedProjectName ? `${trimmedProjectName} · ${label}` : label;
  const copiedMessage = isFolder
    ? t('sessions.infoBar.folderPathCopied', 'Copied the path to the folder')
    : t('sessions.infoBar.worktreePathCopied', 'Copied the path to the worktree');

  const handleCopy = useCallback(() => {
    if (!trimmedPath) return;
    void writeTextToClipboard(trimmedPath).then((ok) => {
      if (ok) toast.success(copiedMessage);
    });
  }, [writeTextToClipboard, trimmedPath, copiedMessage]);

  const Icon = isGitHub ? Github : isFolder ? Folder : WorktreeIcon;
  const glyphProps = stylex.props(styles.locationGlyph);
  const glyph = <Icon {...glyphProps} className={cn(glyphProps.className, className)} />;

  return (
    <Tooltip.Provider delay={300}>
      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            canCopy ? (
              <button
                type="button"
                onClick={handleCopy}
                aria-label={accessibleLabel}
                {...stylex.props(styles.locationButton)}
              >
                {glyph}
              </button>
            ) : (
              <span
                tabIndex={trimmedProjectName ? 0 : undefined}
                aria-label={accessibleLabel}
                {...stylex.props(styles.locationStatic)}
              >
                {glyph}
              </span>
            )
          }
        />
        <Tooltip.Content side="top">
          <span {...stylex.props(styles.tooltipLabel)}>{tooltipLabel}</span>
          {canCopy ? (
            <span {...stylex.props(styles.tooltipHint)}>
              {t('sessions.infoBar.copyPathHint', 'click to copy path')}
            </span>
          ) : null}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

export function ContextChip({
  projectName,
  branch,
  workspaceLocation,
  pr,
  onOpenPr,
  prHistory,
  onOpenHistoryPr,
  prLinks,
  actions,
  autoDelivery,
  onOpenAllChanges,
  diffStat,
  prCiRuns,
  prCiSource,
  prCiNotice,
  onOpenPrCiRun,
  prCiState,
  ...itemMode
}: {
  projectName?: string | null;
  branch?: string | null;
  /** The session's on-disk location: a worktree or a local folder. Drives the
   *  leading glyph (worktree/folder mark vs the default branch icon) and makes
   *  it a click-to-copy control for `path`. Omit for remote/repo-only sessions
   *  that have no local path to surface (leading icon stays an inert branch). */
  workspaceLocation?: { kind: WorkspaceLocationKind; path?: string | null } | null;
  pr?: PullRequestBadgeMeta | null;
  onOpenPr?: () => void;
  /** Every PR of this context, `pr` first (see `resolveSessionPullRequestHistory`).
   *  With more than one, the PR marker opens this list instead of `pr` directly. */
  prHistory?: readonly SessionPullRequestView[];
  /** Open an older PR from the history list; the first entry uses `onOpenPr`. */
  onOpenHistoryPr?: (view: SessionPullRequestView) => void;
  /** Linked pull requests of the Session. When set, the PR marker opens this
   *  list (link, unlink, open) instead of `prHistory`. */
  prLinks?: SessionPullRequestLinksProps;
  /** Agent-driven PR/worktree actions pinned after the context summary. */
  actions?: readonly ContextChipAction[];
  /** Auto delivery entry inside the right-side More menu (GitHub/GitLab only). */
  autoDelivery?: ContextChipAutoDeliveryAction | null;
  /** Open the complete working-tree diff. */
  onOpenAllChanges?: () => void;
  diffStat?: LineChange | null;
  prCiRuns?: readonly PrCiRun[];
  prCiSource?: 'head' | 'merge-queue';
  prCiNotice?: string | null;
  onOpenPrCiRun?: (run: PrCiRun) => void;
  /** CI verdict from session metadata, the same value the sidebar shows. Live
   *  runs only list the checks; they never change this summary. */
  prCiState?: SessionPullRequestCiState | null;
} & InfoBarItemMode) {
  const { writeTextToClipboard } = useWindowClipboard();
  const { t } = useTranslation();
  const hasDiff = hasWorkspaceChanges(diffStat);
  const hasPrLinks = Boolean(prLinks && prLinks.items.length > 0);
  const trimmedBranch = branch?.trim() || '';
  if (
    !pr &&
    !hasPrLinks &&
    !projectName &&
    !trimmedBranch &&
    !hasDiff &&
    !actions?.length &&
    !autoDelivery
  )
    return null;

  const status: PrDisplayStatus | null = pr ? (pr.status ?? 'open') : null;
  const prPresentation = pr ? resolveGitHostPresentationFromUrl(pr.url) : null;
  const statusMeta = status && prPresentation ? prPresentation.getStatusVisual(status) : null;
  // The neutral leading glyph reflects the session's location/identity: the
  // GitHub mark for a GitHub session (always a worktree, so its worktree-ness is
  // noise), a worktree mark for a local worktree, a folder for a local folder,
  // else a plain branch icon — matching the sidebar's GitHub-suppressed worktree
  // badge so the identity reads the same everywhere.
  const LocationIcon =
    workspaceLocation?.kind === 'github-worktree'
      ? Github
      : workspaceLocation?.kind === 'worktree'
        ? WorktreeIcon
        : workspaceLocation?.kind === 'folder'
          ? Folder
          : GitBranch;
  // Expanded icon reflects PR state (open/merged/closed) or the location when
  // there is no PR; the COLLAPSED chip is always a neutral location icon so the
  // cluster stays uniform-width (the "#1234" label lived only here and caused
  // the layout jump on hand-off).
  const StatusIcon = statusMeta?.icon ?? LocationIcon;
  const parsedPr = pr ? parsePullRequestUrl(pr.url) : null;
  const prProvider = parsedPr?.provider ?? 'github';
  const prNumber = pr ? (parsedPr?.number ?? getSessionPullRequestLegacyFields(pr).number) : null;
  const value = pr
    ? prNumber
      ? formatPullRequestNumber(prProvider, prNumber)
      : pullRequestShortLabel(prProvider)
    : undefined;
  const label =
    pr || hasPrLinks
      ? prProvider === 'gitlab'
        ? t('sessions.pr.openMr', 'Open merge request')
        : t('sessions.pr.openTab', 'Open pull request')
      : trimmedBranch || projectName || t('sessions.infoBar.context', 'Work context');

  if (itemMode.mode === 'cluster') {
    return <ClusterChip icon={LocationIcon} label={label} onPromote={itemMode.onPromote} />;
  }

  const copyBranchLabel = t('sessions.copyBranchName', 'Copy branch name');
  const handleCopyBranch = () => {
    if (!trimmedBranch) return;
    void writeTextToClipboard(trimmedBranch).then((ok) => {
      if (ok) {
        toast.success(t('sessions.currentBranchCopied', 'Current branch name copied to clipboard'));
      }
    });
  };

  const leadLinkItem = !pr && hasPrLinks ? prLinks?.items[0] : undefined;
  const fallbackPrMarker = leadLinkItem ? (
    <>
      {leadLinkItem.kind === 'associated' ? (
        <SessionPrIcon
          prStatus={leadLinkItem.view.displayStatus}
          prCiState={leadLinkItem.view.ci}
          provider={leadLinkItem.view.provider}
          prUrl={leadLinkItem.url}
        />
      ) : leadLinkItem.reason === 'checking' ? (
        <CircleDashed {...stylex.props(themeStyles.glyph)} aria-hidden="true" />
      ) : (
        <CircleAlert {...stylex.props(themeStyles.glyph)} aria-hidden="true" />
      )}
      <span {...stylex.props(themeStyles.layout)}>
        {leadLinkItem.kind === 'associated'
          ? leadLinkItem.view.number != null
            ? formatPullRequestNumber(
                leadLinkItem.view.provider ?? 'github',
                leadLinkItem.view.number
              )
            : pullRequestShortLabel(leadLinkItem.view.provider ?? 'github')
          : (() => {
              const p = parsePullRequestUrl(leadLinkItem.url)?.provider ?? 'github';
              return leadLinkItem.number != null
                ? formatPullRequestNumber(p, leadLinkItem.number)
                : pullRequestShortLabel(p);
            })()}
      </span>
    </>
  ) : null;
  const hasLiveCiPill = Boolean(pr && ((prCiRuns && prCiRuns.length > 0) || prCiNotice));
  const prIcon = hasLiveCiPill ? (
    <>
      <span {...stylex.props(styles.prIconCompact)} data-context-pr-icon="compact">
        <SessionPrIcon
          prStatus={status ?? 'open'}
          prCiState={prCiState}
          provider={prProvider}
          prUrl={pr?.url}
        />
      </span>
      <span {...stylex.props(styles.prIconExpanded)} data-context-pr-icon="expanded">
        <SessionPrIcon
          prStatus={status ?? 'open'}
          prCiState={null}
          provider={prProvider}
          prUrl={pr?.url}
        />
      </span>
    </>
  ) : (
    <SessionPrIcon
      prStatus={status ?? 'open'}
      prCiState={prCiState}
      provider={prProvider}
      prUrl={pr?.url}
    />
  );
  const prMarker = (
    <>
      {prIcon}
      {value ? <span {...stylex.props(themeStyles.layout)}>{value}</span> : null}
    </>
  );
  const prControl = pr ? (
    prLinks && hasPrLinks ? (
      <LinkedPrControl links={prLinks}>{prMarker}</LinkedPrControl>
    ) : prHistory && prHistory.length > 1 ? (
      <PrHistoryControl history={prHistory} onOpenCurrent={onOpenPr} onOpenOlder={onOpenHistoryPr}>
        {prMarker}
      </PrHistoryControl>
    ) : onOpenPr ? (
      <button
        type="button"
        onClick={onOpenPr}
        aria-label={
          prProvider === 'gitlab'
            ? t('sessions.pr.openMr', 'Open merge request')
            : t('sessions.pr.openTab', 'Open pull request')
        }
        title={
          prProvider === 'gitlab'
            ? t('sessions.pr.openMr', 'Open merge request')
            : t('sessions.pr.openTab', 'Open pull request')
        }
        className={cn(stylex.props(styles.prButton).className, INFO_BAR_TEXT_CLASS)}
      >
        {prMarker}
      </button>
    ) : (
      <span {...stylex.props(styles.prStatic)}>{prMarker}</span>
    )
  ) : prLinks && hasPrLinks && fallbackPrMarker ? (
    <LinkedPrControl links={prLinks}>{fallbackPrMarker}</LinkedPrControl>
  ) : undefined;

  const prCiControl = prControl ? (
    <div {...stylex.props(styles.prCiGroup)} data-context-pr-ci-group="">
      {prControl}
      {hasLiveCiPill ? (
        <span {...stylex.props(styles.ciSlot)}>
          <PrCiPill
            runs={prCiRuns}
            source={prCiSource}
            notice={prCiNotice}
            state={prCiState}
            onOpenRun={onOpenPrCiRun}
            inset
          />
        </span>
      ) : null}
    </div>
  ) : undefined;

  // When a primary PR, an on-disk location control, and a branch are all
  // present, omit the redundant inline projectName so the branch stays legible;
  // LocationControl still exposes the full repo name in its tooltip and label.
  const showProjectName = Boolean(projectName && !(pr && workspaceLocation && trimmedBranch));

  const locationControl = workspaceLocation ? (
    <LocationControl
      kind={workspaceLocation.kind}
      path={workspaceLocation.path}
      projectName={showProjectName ? null : projectName}
    />
  ) : null;

  // Omit the inline branch glyph when the stage's own leading icon already fell
  // back to GitBranch (no PR and no on-disk location) so it never doubles up.
  const showBranchGlyph = Boolean(prControl || locationControl);

  const summary = (
    <span {...stylex.props(styles.summaryRow)}>
      {showProjectName ? <span {...stylex.props(styles.projectName)}>{projectName}</span> : null}
      {trimmedBranch ? (
        <button
          type="button"
          onClick={handleCopyBranch}
          aria-label={`${copyBranchLabel}: ${trimmedBranch}`}
          title={copyBranchLabel}
          {...stylex.props(styles.branchButton, !showProjectName && styles.branchButtonLeading)}
        >
          {showBranchGlyph ? (
            <GitBranch
              {...stylex.props(styles.branchGlyph)}
              data-context-branch-icon=""
              aria-hidden="true"
            />
          ) : null}
          <span {...stylex.props(styles.branchName)}>{trimmedBranch}</span>
        </button>
      ) : null}
    </span>
  );

  // The line totals sit on the right edge in their own tinted chip, colored
  // like GitHub's (the PR's green and red), apart from the repo/branch text.
  // Under squeeze the action label truncates first; the totals clip last,
  // inside their own chip rather than past the bar.
  const diffChip =
    hasDiff && diffStat ? (
      <button
        type="button"
        onClick={onOpenAllChanges}
        disabled={!onOpenAllChanges}
        aria-label={t('sessions.detailTabs.allChanges', 'All Changes')}
        title={t('sessions.detailTabs.allChanges', 'All Changes')}
        className={cn(stylex.props(styles.diffChip).className, INFO_BAR_TEXT_CLASS)}
      >
        {diffStat.add + diffStat.del > 0 ? (
          <>
            <span {...stylex.props(styles.diffAdded)}>+{diffStat.add}</span>
            <span {...stylex.props(styles.diffRemoved)}>−{diffStat.del}</span>
          </>
        ) : (
          <span>
            {t('sessions.fileProvider.fileCount', '{{count}} files', { count: diffStat.files })}
          </span>
        )}
      </button>
    ) : null;
  const trailing =
    diffChip || actions?.length || autoDelivery ? (
      <>
        {diffChip}
        {actions?.length || autoDelivery ? (
          <ContextChipActions actions={actions ?? []} autoDelivery={autoDelivery} />
        ) : null}
      </>
    ) : undefined;

  return (
    <StageChip
      icon={StatusIcon}
      // No PR: the leading icon IS the worktree/folder glyph, so make it the
      // interactive copy control. When a PR takes the leading (status) icon, the
      // control rides in the `leading` slot instead so both stay reachable.
      iconOverride={prCiControl ?? locationControl ?? undefined}
      label={label}
      textClassName={stylex.props(styles.textMuted).className}
      summary={summary}
      leading={prCiControl ? locationControl : undefined}
      trailing={trailing}
    />
  );
}

const prHistoryStyles = stylex.create({
  header: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[2],
    padding: `${space[2]} ${space[2]} ${space[1]}`,
    fontSize: text.footnoteSize,
  },
  title: { color: colors.label, fontWeight: 500 },
  count: { color: colors.secondaryLabel },
  list: { maxHeight: 280, overflowY: 'auto', padding: space[1], margin: 0, listStyle: 'none' },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
    minHeight: '28px',
    paddingInline: space[1.5],
    borderWidth: 0,
    borderRadius: '6px',
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: 'inherit',
    font: 'inherit',
    fontSize: text.footnoteSize,
    textAlign: 'left',
    cursor: 'pointer',
  },
  rowStatic: { cursor: 'default', backgroundColor: 'transparent' },
  number: { flex: 1, color: colors.label, fontVariantNumeric: 'tabular-nums' },
});

/**
 * The context stage's PR marker when the conversation has created more than
 * one PR. The marker still shows the current PR; one click lists every PR so
 * an earlier one is never lost when a newer one takes the stage.
 */
function PrHistoryControl({
  history,
  onOpenCurrent,
  onOpenOlder,
  children,
}: {
  history: readonly SessionPullRequestView[];
  onOpenCurrent?: () => void;
  onOpenOlder?: (view: SessionPullRequestView) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = t('sessions.pr.history', 'Pull requests ({{count}})', { count: history.length });
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={
          <button
            type="button"
            aria-label={label}
            title={label}
            className={cn(
              stylex.props(styles.prButton, open && styles.prCiCellOpen).className,
              INFO_BAR_TEXT_CLASS
            )}
          >
            {children}
            <ChevronDown {...stylex.props(themeStyles.glyph)} aria-hidden="true" />
          </button>
        }
      />
      <Popover.Content
        side="top"
        align="start"
        sideOffset={8}
        aria-label={label}
        xstyle={themeStyles.panel}
      >
        {/* One child: the popup surface spaces its direct children apart. */}
        <div>
          <div {...stylex.props(prHistoryStyles.header)}>
            <span {...stylex.props(prHistoryStyles.title)}>
              {t('sessions.pr.historyTitle', 'Pull requests')}
            </span>
            <span {...stylex.props(prHistoryStyles.count)}>{history.length}</span>
          </div>
          <ul {...stylex.props(prHistoryStyles.list)}>
            {history.map((view, index) => {
              const isCurrent = index === 0;
              const openPr = isCurrent
                ? onOpenCurrent
                : onOpenOlder
                  ? () => onOpenOlder(view)
                  : undefined;
              const content = (
                <>
                  <SessionPrIcon
                    prStatus={view.displayStatus}
                    prCiState={view.ci}
                    provider={view.provider}
                    prUrl={view.url}
                  />
                  <span {...stylex.props(prHistoryStyles.number)}>
                    {view.number != null
                      ? formatPullRequestNumber(view.provider ?? 'github', view.number)
                      : pullRequestShortLabel(view.provider ?? 'github')}
                  </span>
                  {isCurrent ? <Badge>{t('sessions.pr.historyCurrent', 'Current')}</Badge> : null}
                </>
              );
              return (
                <li key={view.url}>
                  {openPr ? (
                    <button
                      type="button"
                      title={view.url}
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => {
                        setOpen(false);
                        openPr();
                      }}
                      {...stylex.props(prHistoryStyles.row)}
                    >
                      {content}
                    </button>
                  ) : (
                    <span {...stylex.props(prHistoryStyles.row, prHistoryStyles.rowStatic)}>
                      {content}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}

/**
 * The PR marker of a Session whose links are manageable: one click lists every
 * pull request the Session holds (primary first, any repository), with Unlink
 * on each row and a paste field to link another.
 */
function LinkedPrControl({
  links,
  children,
}: {
  links: SessionPullRequestLinksProps;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = t('sessions.prLinks.title', 'Linked pull requests');
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={
          <button
            type="button"
            aria-label={label}
            title={label}
            className={cn(
              stylex.props(styles.prButton, open && styles.prCiCellOpen).className,
              INFO_BAR_TEXT_CLASS
            )}
          >
            {children}
            {links.items.length > 1 ? (
              <ChevronDown {...stylex.props(themeStyles.glyph)} aria-hidden="true" />
            ) : null}
          </button>
        }
      />
      <Popover.Content
        side="top"
        align="start"
        sideOffset={8}
        aria-label={label}
        xstyle={themeStyles.panel2}
      >
        <SessionPullRequestLinksPanel
          {...links}
          onOpen={(item) => {
            setOpen(false);
            links.onOpen?.(item);
          }}
        />
      </Popover.Content>
    </Popover.Root>
  );
}

/* ── PR CI checks ────────────────────────────────────────────────────── */

export type PrCiRunStatus =
  | 'success'
  | 'failure'
  | 'running'
  | 'queued'
  | 'skipped'
  /** Cancelled/stale: aborted rather than failed, so it never turns CI red. */
  | 'cancelled';

export type PrCiRun = {
  name: string;
  status: PrCiRunStatus;
  durationMs?: number;
  url?: string;
};

export type PrCiOverall = 'passing' | 'failing' | 'running';

/** Failure dominates; anything still in flight means running; else passing. */
export function summarizePrCiRuns(runs: readonly PrCiRun[]): PrCiOverall {
  if (runs.some((run) => run.status === 'failure')) return 'failing';
  if (runs.some((run) => run.status === 'running' || run.status === 'queued')) return 'running';
  return 'passing';
}

export function mapGitHubCheckRunToPrCiRun(run: GitHubCheckRun): PrCiRun {
  const status: PrCiRun['status'] =
    run.status === 'queued'
      ? 'queued'
      : run.status === 'in_progress'
        ? 'running'
        : run.conclusion === 'success'
          ? 'success'
          : run.conclusion === 'neutral' || run.conclusion === 'skipped'
            ? 'skipped'
            : run.conclusion === 'cancelled' || run.conclusion === 'stale'
              ? 'cancelled'
              : 'failure';
  const startedAtMs = run.startedAt ? Date.parse(run.startedAt) : Number.NaN;
  const completedAtMs = run.completedAt ? Date.parse(run.completedAt) : Number.NaN;
  const durationMs =
    Number.isFinite(startedAtMs) && Number.isFinite(completedAtMs)
      ? Math.max(0, completedAtMs - startedAtMs)
      : undefined;
  return {
    name: run.name,
    status,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(run.htmlUrl ? { url: run.htmlUrl } : {}),
  };
}

export const PR_CI_RUN_ICON: Record<
  PrCiRunStatus,
  { Icon: typeof CircleCheck; className: string }
> = {
  success: { Icon: CircleCheck, className: stylex.props(styles.ciSuccess).className ?? '' },
  failure: { Icon: CircleX, className: stylex.props(styles.ciFailure).className ?? '' },
  running: { Icon: CircleDot, className: stylex.props(styles.ciRunning).className ?? '' },
  queued: { Icon: CircleDot, className: stylex.props(styles.ciQueued).className ?? '' },
  skipped: { Icon: CircleMinus, className: stylex.props(styles.ciSkipped).className ?? '' },
  cancelled: { Icon: CircleSlash, className: stylex.props(styles.ciSkipped).className ?? '' },
};

/** Session metadata CI code as a pill verdict; null when metadata has none. */
function getPrCiOverallFromState(
  state: SessionPullRequestCiState | null | undefined
): PrCiOverall | null {
  if (state === 's') return 'passing';
  if (state === 'f' || state === 'e') return 'failing';
  if (state === 'p' || state === 'x') return 'running';
  return null;
}

/** The verdict is the metadata CI code, the same one the sidebar and the Fix CI
 *  gate read; without one the pill only lists the runs. */
export function usePrCiPresentation(
  runs: readonly PrCiRun[],
  state?: SessionPullRequestCiState | null
) {
  const { t } = useTranslation();
  const overall = getPrCiOverallFromState(state);
  const settled = runs.filter((run) => run.status !== 'running' && run.status !== 'queued').length;
  const overallLabel =
    overall === 'passing'
      ? t('sessions.prCi.passing', 'CI passed')
      : overall === 'failing'
        ? t('sessions.prCi.failing', 'CI failed')
        : overall === 'running'
          ? t('sessions.prCi.running', 'CI running')
          : null;
  const toneClassName =
    overall === 'passing'
      ? stylex.props(styles.ciSuccess).className
      : overall === 'failing'
        ? stylex.props(styles.ciFailure).className
        : overall === 'running'
          ? stylex.props(styles.ciRunning).className
          : stylex.props(styles.ciUnknown).className;
  const VerdictIcon =
    overall === 'passing' ? CircleCheck : overall === 'failing' ? CircleX : CircleDot;
  return { overall, settled, overallLabel, toneClassName, VerdictIcon };
}

function PrCiPopoverBody({
  runs,
  source = 'head',
  notice,
  state,
  onOpenRun,
}: {
  runs: readonly PrCiRun[];
  source?: 'head' | 'merge-queue';
  notice?: string | null;
  state?: SessionPullRequestCiState | null;
  onOpenRun?: (run: PrCiRun) => void;
}) {
  const { t } = useTranslation();
  const durationUnitLabels = getDurationUnitLabels(t);
  const { settled, overallLabel, toneClassName } = usePrCiPresentation(runs, state);
  const ciOverallProps = stylex.props(styles.ciOverall);
  const ciListProps = stylex.props(styles.ciList);
  const ciRunGlyphProps = stylex.props(styles.ciRunGlyph);
  const isMergeQueue = source === 'merge-queue';
  const headerText = isMergeQueue
    ? overallLabel
      ? `${t('sessions.prCi.mergeQueueLabel', 'Merge queue')} · ${overallLabel}`
      : t('sessions.prTab.mergeQueueChecks', 'Merge queue checks')
    : (overallLabel ?? t('sessions.prCi.label', 'CI checks'));
  const header = (
    <div className={cn(stylex.props(styles.ciHeaderRow).className, INFO_BAR_TEXT_CLASS)}>
      <span {...ciOverallProps} className={cn(ciOverallProps.className, toneClassName)}>
        {headerText}
      </span>
      {runs.length > 0 ? (
        <span {...stylex.props(styles.ciCount)}>
          · {settled}/{runs.length}
        </span>
      ) : null}
    </div>
  );
  const noticeRow = notice ? (
    <div
      data-pr-ci-notice=""
      className={cn(
        stylex.props(styles.ciNotice, runs.length > 0 && styles.ciNoticeDivided).className,
        INFO_BAR_TEXT_CLASS
      )}
    >
      {notice}
    </div>
  ) : null;
  if (runs.length === 0) {
    return (
      <div {...stylex.props(styles.ciPanel)}>
        {header}
        {noticeRow}
      </div>
    );
  }
  return (
    <div {...stylex.props(styles.ciPanel)}>
      {header}
      {noticeRow}
      <ul
        {...ciListProps}
        className={cn(ciListProps.className, 'scrollbar-pro', INFO_BAR_TEXT_CLASS)}
      >
        {runs.map((run) => {
          const { Icon: RunIcon, className: runClassName } = PR_CI_RUN_ICON[run.status];
          const duration =
            run.durationMs != null && run.durationMs > 0
              ? formatDurationCompact(run.durationMs, durationUnitLabels)
              : null;
          const row = (
            <>
              <RunIcon
                {...ciRunGlyphProps}
                className={cn(ciRunGlyphProps.className, runClassName)}
                aria-hidden="true"
              />
              <span {...stylex.props(styles.ciRunName)}>{run.name}</span>
              {duration ? <span {...stylex.props(styles.ciRunDuration)}>{duration}</span> : null}
            </>
          );
          return (
            <li key={run.name}>
              {run.url && onOpenRun ? (
                <button
                  type="button"
                  onClick={() => onOpenRun(run)}
                  {...stylex.props(styles.ciRunRow, styles.ciRunButton)}
                >
                  {row}
                </button>
              ) : (
                <span {...stylex.props(styles.ciRunRow)}>{row}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * PR CI verdict as a compact icon button. It only appears INSIDE the PR
 * context when that item is expanded on the stage (never a standalone cluster
 * icon). The verdict icon carries the color (green passing / red failing /
 * amber running, with a muted "done/total" while running); there is no tinted
 * fill, so the bar stays quiet. A single click opens the check-run list.
 */
export function PrCiPill({
  runs,
  source = 'head',
  notice,
  state,
  onOpenRun,
  inset = false,
}: {
  runs: readonly PrCiRun[] | undefined;
  source?: 'head' | 'merge-queue';
  notice?: string | null;
  /** Session metadata CI code; it decides the verdict when present. */
  state?: SessionPullRequestCiState | null;
  /** Open a check run (e.g. its GitHub Actions page). */
  onOpenRun?: (run: PrCiRun) => void;
  /** Concentric inset sizing when grouped inside the unified PR·CI capsule. */
  inset?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const runList = runs ?? [];
  const hasRuns = runList.length > 0;
  const presentation = usePrCiPresentation(runList, state);
  if (!hasRuns && !notice) return null;

  const { overall, settled, overallLabel, toneClassName, VerdictIcon } = presentation;
  const prefix =
    source === 'merge-queue'
      ? `${t('sessions.prCi.label', 'CI checks')} · ${t('sessions.prCi.mergeQueueLabel', 'Merge queue')}`
      : t('sessions.prCi.label', 'CI checks');
  const label = overallLabel ? `${prefix} · ${overallLabel}` : prefix;
  const pillProps = stylex.props(
    styles.ciPillButton,
    inset && styles.prCiCellInset,
    open && (inset ? styles.prCiCellOpen : styles.ciPillOpen)
  );
  const ciRunGlyphProps = stylex.props(styles.ciRunGlyph);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={
          <button
            type="button"
            aria-label={label}
            title={label}
            {...pillProps}
            className={cn(pillProps.className, INFO_BAR_TEXT_CLASS)}
          >
            <VerdictIcon
              {...ciRunGlyphProps}
              className={cn(ciRunGlyphProps.className, toneClassName)}
              aria-hidden="true"
            />
            {overall === 'running' && hasRuns ? (
              <span {...stylex.props(styles.ciPillCount)}>
                {settled}/{runList.length}
              </span>
            ) : null}
          </button>
        }
      />
      <Popover.Content
        side="top"
        align="start"
        sideOffset={8}
        aria-label={t('sessions.prCi.label', 'CI checks')}
        padding="none"
        maxWidth="min(24rem, 90vw)"
        xstyle={styles.ciPopover}
      >
        <PrCiPopoverBody
          runs={runList}
          source={source}
          notice={notice}
          state={state}
          onOpenRun={onOpenRun}
        />
      </Popover.Content>
    </Popover.Root>
  );
}

/** Stable identity signature for the schedule set (drives recency focus). */
export function useScheduledTaskSignature(
  tasks: readonly PendingScheduledTask[] | undefined,
  associatedSchedules?: readonly SessionAssociatedSchedule[]
): string | null {
  return useMemo(() => {
    const parts: string[] = [];
    if (tasks && tasks.length > 0) {
      parts.push(...tasks.map((task) => `task:${task.id}`).sort());
    }
    if (associatedSchedules && associatedSchedules.length > 0) {
      parts.push(
        ...associatedSchedules.map((schedule) => `schedule:${schedule.scheduleId}`).sort()
      );
    }
    return parts.length > 0 ? parts.join(',') : null;
  }, [associatedSchedules, tasks]);
}

const themeStyles = stylex.create({
  layout: {
    display: { default: 'none', '@container (min-width: 420px)': 'inline' },
    flexShrink: 0,
    fontVariantNumeric: 'tabular-nums',
  },
  glyph: { height: themeSpace[3], width: themeSpace[3], flexShrink: 0 },
  panel: {
    width: 'max-content',
    maxWidth: 'min(20rem,90vw)',
    padding: 0,
    boxShadow: uiShadow.popover,
  },
  panel2: { width: 'min(22rem,90vw)', padding: 0, boxShadow: uiShadow.popover },
});
