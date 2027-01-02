import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, space } from '@lody/ui/tokens/scales.stylex';
import { cn } from '@lody/views/lib/cn';
import { LockKeyhole, MonitorPlay, Smartphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import type {
  PendingScheduledTask,
  LineChange,
  MachineId,
  SessionGoalCommand,
  SessionGoalMessage,
  SessionPullRequestCiState,
  SessionPullRequestView,
} from '@lody/shared';
import type { PullRequestBadgeMeta } from './pull-request-badge';
import { hasWorkspaceChanges, sanitizeGoalObjective } from '@lody/shared';
import { composerSurfaceStyles } from '@/components/chat/composer-surface';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { INFO_BAR_TEXT_CLASS } from './info-bar-type';
import { ActionChip, PopoverActionChip } from './info-chip';
import { QueueDockContext } from './message-queue/surface';
import {
  ContextChip,
  GoalChip,
  ScheduleChip,
  StatusChip,
  ScheduleSourceChip,
  prefersReducedMotion,
  useScheduledTaskSignature,
  type GoalChipCommandHandler,
  type ContextChipAction,
  type ContextChipAutoDeliveryAction,
  type PrCiRun,
  type WorkspaceLocationKind,
} from './session-info-chips';
import type { SessionStatusStripState } from './session-status-strip';
import {
  hasRoostHistorySyncNotice,
  RoostHistorySyncIndicator,
  SessionSyncingIndicator,
  type SessionSyncIndicatorVariant,
} from './session-syncing-indicator';
import type { RoostHistorySyncState } from '@lody/shared';
import { SessionMachineInfo } from './session-machine-info';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeDuration,
  themeEasing,
  themeFontWeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';
import type { SessionPullRequestLinksProps } from './session-pr-links';
import type { SessionAssociatedSchedule } from './session-associated-schedules';

export type InfoBarItemKey = 'status' | 'goal' | 'schedule' | 'scheduleSource' | 'context';

export type SessionInfoBarProps = {
  status: SessionStatusStripState | null;
  /** Persistent execution target, outside the cluster/stage selection. */
  machine?: SessionMachineInfo | null;
  /** Mobile keeps the target as an icon; its full name remains in the card. */
  compactMachineInfo?: boolean;
  /** Manual wake handler for a sleeping cloud machine target. */
  onWakeCloudMachine?: (machineId: MachineId) => Promise<void> | void;
  /** The schedule that started this session; the chip is the way back to it. */
  scheduleSource?: { title: string; onOpen: () => void } | null;
  /**
   * The queued-turn sheet. Not a bar item: it sits on the bar's top edge, or,
   * when the bar has nothing to show, directly on the composer below.
   */
  queue?: ReactNode;
  /** Active/paused/terminal goal snapshot; the chip replaces the old sticky top banner. */
  goal?: SessionGoalMessage | null;
  goalCommands?: readonly SessionGoalCommand[];
  goalPendingCommand?: SessionGoalCommand | null;
  onGoalCommand?: GoalChipCommandHandler;
  onGoalDismiss?: (goal: SessionGoalMessage) => void;
  /** Pending cron/wakeup tasks (derived from history); countdown chip. */
  scheduledTasks?: readonly PendingScheduledTask[];
  /** Workspace scheduled tasks that will send future messages into this session. */
  associatedSchedules?: readonly SessionAssociatedSchedule[];
  /** CI check runs for the session's PR; cluster-only verdict chip (click = popover). */
  prCiRuns?: readonly PrCiRun[];
  prCiSource?: 'head' | 'merge-queue';
  prCiNotice?: string | null;
  onOpenPrCiRun?: (run: PrCiRun) => void;
  /** Compact CI state from the session row; live runs override it when present. */
  prCiState?: SessionPullRequestCiState | null;
  projectName?: string | null;
  branch?: string | null;
  /** The session's on-disk location (worktree vs local folder) + its resolved
   *  path; drives the context chip's leading glyph and its click-to-copy. Omit
   *  for remote/repo-only sessions with no local path. */
  workspaceLocation?: { kind: WorkspaceLocationKind; path?: string | null } | null;
  pr?: PullRequestBadgeMeta | null;
  onOpenPr?: () => void;
  /** Every PR of the described context, `pr` first; more than one turns the
   *  PR marker into a history list. */
  prHistory?: readonly SessionPullRequestView[];
  onOpenHistoryPr?: (view: SessionPullRequestView) => void;
  /** Linked pull requests; the PR marker opens this list when set. */
  prLinks?: SessionPullRequestLinksProps;
  /** Agent-driven PR/worktree actions shown inside the context stage. */
  contextActions?: readonly ContextChipAction[];
  /** Auto delivery entry inside the context stage's right-side More menu. */
  autoDeliveryAction?: ContextChipAutoDeliveryAction | null;
  /** Open the complete working-tree diff from the context diffstat. */
  onOpenAllChanges?: () => void;
  /** Related-Sessions chip (opener + Sessions/Tabs created here). A plain
   *  cluster action with its own popover; never staged. Pass it only when a
   *  relation exists, so an otherwise empty bar still hides. */
  relations?: ReactNode;
  /** Repositories of a multi-repository conversation: a plain cluster action
   *  with its own popover, placed before Related sessions; never staged. */
  projectMembers?: ReactNode;
  /** Open the session Browser panel. Renders a
   *  plain action chip in the cluster zone (no stage form). */
  onOpenBrowser?: () => void;
  onOpenIosSimulator?: () => void;
  onOpenAndroidEmulator?: () => void;
  /** Mobile team workspace: persistent effective privacy status. */
  privateAccessStatus?: { label: string; description: string; onAction?: () => void };
  diffStat?: LineChange | null;
  /** Desktop-only ambient doc catch-up state: a quiet spinner pinned to the
   *  bar's right edge. Not a cluster/stage item — it must never steal focus
   *  or relayout the canonical order. */
  syncing?: boolean;
  /** Overrides `syncing` with a specific conversation content-sync state. */
  syncStatus?: SessionSyncIndicatorVariant | null;
  historySync?: RoostHistorySyncState;
  /** Mobile native shell only: lift the bar above the session drawer's
   *  transparent z-30 left-edge swipe-back strip, which otherwise covers the
   *  leftmost ~48px of the row and swallows taps on the first chip. Same
   *  treatment (and same trade-off) as the composer's `protectFromEdgeBackZone`. */
  protectFromEdgeBackZone?: boolean;
  /** Storybook/testing aid: initial staged item. */
  initialStage?: InfoBarItemKey;
};

/**
 * Desktop-only info bar glued above the composer, following the
 * "canonical cluster + fixed stage" model:
 *
 *   [☁][⏰][◎]  │  ⑂#2857 loro-dev/lody · branch · ±diff [CI] ↗
 *    cluster (collapsed,   stage (THE active item: icon marker,
 *    fixed canonical order) summary = detail, CI pill when PR)
 *
 * - The cluster keeps a constant order (status > goal > schedule > context);
 *   items return to their own slot when they leave the stage — no MRU-style
 *   reshuffling, spatial memory stays intact. The CI verdict is NOT a cluster
 *   item: it rides inside the context item as a "CI" pill and is therefore
 *   only visible when the PR is expanded on the stage.
 * - Invariants: with no items the bar hides entirely; with items, exactly
 *   ONE is always expanded on the stage (the rightmost item IS the expanded
 *   one — there is no fully-collapsed state). Clicking a cluster chip
 *   promotes it; the STAGE ICON is an inert marker (clicking it must never
 *   relayout or collapse); clicking the stage SUMMARY (with its resting ↗)
 *   opens the item's detail surface — popover, or the PR tab for context.
 *   The CI chip opts out: always collapsed, one click toggles its check-run
 *   popover.
 * - Focus is recency-driven: when an item appears or meaningfully changes
 *   (goal created/paused, schedule added, PR created, offline began) it
 *   takes the stage. Stage content only leaves by promoting another item or
 *   by its own data disappearing.
 * - Stage selection is session-view local and intentionally not persisted.
 *
 * The message queue intentionally stays OUT of the bar — pending sends need
 * persistent visibility and direct manipulation next to the composer.
 */

const DARK =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

const QUEUE_ENTER_MS = 250;
const QUEUE_EXIT_MS = 150;
const QUEUE_ENTER_EASE = 'cubic-bezier(0.2, 0, 0, 1)';
const QUEUE_EXIT_EASE = 'cubic-bezier(0, 0, 0.2, 1)';
const DOCK_RADIUS_PX = 12;
const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';

type QueueSlotPhase = 'closed' | 'entering' | 'open' | 'exiting';

const styles = stylex.create({
  simulatorChoices: { display: 'flex', flexDirection: 'column', gap: space[1], padding: space[2] },
  compactPrivateLabel: {
    display: {
      default: 'inline',
      '@container (max-width: 420px)': 'none',
    },
  },
  /** The queue sheet is inset past the rounded corners of the surface it sits
   *  on (the bar pill or the composer), so its square bottom meets a straight
   *  edge. */
  queueSheet: { marginInline: themeSpace[3] },
  bar: {
    width: '100%',
    flexShrink: 0,
    backgroundColor: themeColors.background,
    paddingTop: '1px',
    paddingBottom: themeSpace[2],
  },
  /** Standalone inset queue sits 0px flush directly onto the composer below. */
  barFlush: { paddingBottom: 0 },
  /** Unified 2-tier dock shell masked by one rounded SVG shape so the info bar
   *  keeps 12px corners at h=0, sweeps continuously through 0<h<12, and seats
   *  with a completely flat top edge once the queue is open. */
  unifiedDock: {
    position: 'relative',
    width: '100%',
    display: 'flex',
    flexDirection: 'column',
    borderRadius: themeRadius.xl,
    cornerShape: corner.round,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    boxShadow: 'none',
  },
  unifiedDockMaskDefs: {
    position: 'absolute',
    width: 0,
    height: 0,
    overflow: 'hidden',
    pointerEvents: 'none',
  },
  unifiedDockContent: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    overflow: 'hidden',
    borderRadius: themeRadius.xl,
    cornerShape: corner.round,
  },
  unifiedDockStroke: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    pointerEvents: 'none',
    zIndex: 2,
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: `${QUEUE_EXIT_MS}ms`,
    transitionTimingFunction: QUEUE_EXIT_EASE,
  },
  unifiedDockStrokeActive: {
    opacity: 1,
    transitionDuration: `${QUEUE_ENTER_MS}ms`,
    transitionTimingFunction: QUEUE_ENTER_EASE,
  },
  unifiedDockOuterPath: {
    fill: 'none',
    stroke: {
      default: 'hsl(var(--foreground) / 0.085)',
      [DARK]: 'hsl(0 0% 100% / 0.08)',
    },
    strokeWidth: '0.5',
  },
  unifiedDockDividerLine: {
    stroke: {
      default: 'hsl(var(--foreground) / 0.055)',
      [DARK]: 'hsl(0 0% 100% / 0.07)',
    },
    strokeWidth: '0.5',
  },
  unifiedQueueSlot: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'flex-end',
    overflow: 'hidden',
    flexShrink: 0,
    backgroundColor: {
      default: 'color-mix(in oklab, hsl(var(--background)) 55%, hsl(var(--card)))',
      [DARK]: colors.elevatedBackground,
    },
    transitionProperty: {
      default: 'height',
      [REDUCED_MOTION]: 'opacity',
    },
  },
  unifiedQueueInner: {
    flexShrink: 0,
    transitionProperty: 'opacity',
  },
  unifiedQueueTopFeather: {
    position: 'absolute',
    insetInline: 0,
    top: 0,
    height: '14px',
    pointerEvents: 'none',
    zIndex: 1,
    backgroundImage: {
      default:
        'linear-gradient(to bottom, color-mix(in oklab, hsl(var(--background)) 55%, hsl(var(--card))), transparent)',
      [DARK]: `linear-gradient(to bottom, ${colors.elevatedBackground}, transparent)`,
    },
  },
  /** The native session drawer's transparent edge-back strip is z-30 and spans
   *  the body's left 48px. Elevating this band keeps the leading chip
   *  tappable; message body above still owns edge-back swipes. */
  barEdgeGuard: { position: 'relative', zIndex: 40 },
  barSpacer: {
    height: themeSpace[1],
    width: '100%',
    flexShrink: 0,
  },
  surface: {
    containerType: 'inline-size',
    display: 'flex',
    height: themeSpace[8],
    width: '100%',
    minWidth: 0,
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[1.5],
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: {
      default: 'hsl(var(--foreground) / 0.1)',
      [DARK]: 'color-mix(in oklab, hsl(var(--input-border) / 1) 45%, transparent)',
    },
    borderRadius: themeRadius.xl,
    cornerShape: corner.round,
    backgroundColor: {
      default: 'hsl(var(--composer))',
      [DARK]: 'color-mix(in oklab, hsl(var(--input) / 1) 70%, transparent)',
    },
    paddingInline: themeSpace[2],
  },
  /** The machine button carries its own 8px padding (chips carry 4px): trim
   *  the leading inset so the first glyph sits where a chip's would. */
  surfaceWithMachine: { paddingLeft: themeSpace[1] },
  /** Inside the SVG-masked unified dock the bar keeps a flat top seam and
   *  its exact background color; the outer SVG mask handles all 4 corners. */
  surfaceDocked: {
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: 0,
    backgroundColor: colors.secondaryBackground,
    boxShadow: 'none',
  },
  privateAccessButton: {
    display: 'inline-flex',
    height: themeSpace[6],
    maxWidth: '11rem',
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[1],
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[1],
    color: {
      default: 'oklch(55.5% 0.163 48.998)',
      [DARK]: 'var(--color-amber-300, oklch(87.9% 0.169 91.605))',
    },
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': { ':hover': 'hsl(var(--muted-foreground) / 0.1)' },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  previewActionInk: {
    color: {
      default: 'var(--color-emerald-600, oklch(59.6% 0.145 163.225))',
      [DARK]: 'var(--color-emerald-400, oklch(76.5% 0.177 163.223))',
    },
  },
  privateAccessGlyph: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
  },
  privateAccessLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: themeFontWeight.medium,
  },
  divider: {
    height: themeSpace[3.5],
    width: '1px',
    flexShrink: 0,
    backgroundColor: 'hsl(var(--muted-foreground) / 0.25)',
  },
  stage: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    alignItems: 'center',
  },
  ambientSync: {
    marginLeft: 'auto',
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
  },
  ambientSyncLabel: {
    display: { default: 'none', '@container (min-width: 560px)': 'inline' },
  },
});

export function SessionInfoBar({
  status,
  machine,
  compactMachineInfo = false,
  onWakeCloudMachine,
  goal,
  goalCommands,
  goalPendingCommand,
  onGoalCommand,
  onGoalDismiss,
  scheduleSource,
  scheduledTasks,
  associatedSchedules,
  prCiRuns,
  prCiSource,
  prCiNotice,
  onOpenPrCiRun,
  prCiState,
  projectName,
  branch,
  workspaceLocation,
  pr,
  onOpenPr,
  prHistory,
  onOpenHistoryPr,
  prLinks,
  contextActions,
  autoDeliveryAction,
  onOpenAllChanges,
  relations,
  projectMembers,
  onOpenBrowser,
  onOpenIosSimulator,
  onOpenAndroidEmulator,
  privateAccessStatus,
  diffStat,
  syncing = false,
  syncStatus,
  historySync,
  protectFromEdgeBackZone = false,
  initialStage,
  queue,
}: SessionInfoBarProps) {
  const { t } = useTranslation();
  const hasDiff = hasWorkspaceChanges(diffStat);
  const hasPrLinks = Boolean(prLinks && prLinks.items.length > 0);
  const hasContext =
    !!pr ||
    hasPrLinks ||
    !!projectName ||
    !!branch ||
    hasDiff ||
    !!contextActions?.length ||
    !!autoDeliveryAction;
  const goalObjective = goal ? sanitizeGoalObjective(goal.objective) : '';
  const hasGoal = !!goal && !!goalObjective;
  const scheduleSignature = useScheduledTaskSignature(scheduledTasks, associatedSchedules);
  const hasSchedule = scheduleSignature !== null;
  const hasStatus = !!status;

  const present: Record<InfoBarItemKey, boolean> = {
    status: hasStatus,
    goal: hasGoal,
    schedule: hasSchedule,
    scheduleSource: !!scheduleSource,
    context: hasContext,
  };
  const defaultKey =
    (['context', 'status', 'goal', 'schedule', 'scheduleSource'] as const).find(
      (key) => present[key]
    ) ?? null;

  const [stage, setStage] = useState<InfoBarItemKey | null>(initialStage ?? defaultKey);

  // Each item has a change signature; when it changes after mount, that item
  // takes the stage. Purely last-event-wins, no priority tiers.
  const statusSignature = status
    ? `${status.kind}:${'machineName' in status ? (status.machineName ?? '') : ''}`
    : null;
  const goalSignature = hasGoal && goal ? `${goal.status}:${goalObjective}` : null;
  // Deliberately omits `autoDeliveryAction`: Auto delivery participates in
  // `hasContext` so the bar mounts when it is the only context, but toggling
  // Auto delivery must never steal stage focus from a staged Goal or Schedule.
  const contextSignature = hasContext
    ? [
        pr?.url ?? '',
        prLinks?.items.map((item) => item.url).join(',') ?? '',
        projectName ?? '',
        branch ?? '',
        diffStat ? `${diffStat.add}:${diffStat.del}:${diffStat.files ?? ''}` : '',
        contextActions?.map((action) => action.id).join(',') ?? '',
      ].join('|')
    : null;

  const mountedRef = useRef(false);
  const prevRef = useRef({
    status: statusSignature,
    goal: goalSignature,
    schedule: scheduleSignature,
    context: contextSignature,
  });
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    const prev = prevRef.current;
    if (statusSignature !== prev.status && statusSignature !== null) {
      setStage('status');
    } else if (goalSignature !== prev.goal && goalSignature !== null) {
      setStage('goal');
    } else if (scheduleSignature !== prev.schedule && scheduleSignature !== null) {
      setStage('schedule');
    } else if (contextSignature !== prev.context && contextSignature !== null) {
      setStage('context');
    }
    prevRef.current = {
      status: statusSignature,
      goal: goalSignature,
      schedule: scheduleSignature,
      context: contextSignature,
    };
  }, [statusSignature, goalSignature, scheduleSignature, contextSignature]);

  // With no staged items the bar hides unless it still owns a standalone
  // action, execution target or ambient syncing state. A reported preview is often the only
  // context a chat-only Session has, so dropping the Browser action here would
  // leave no visible path from the report to the preview.
  // The bar owns the gap above the composer (the session composer skips its own
  // spacer): 8px under the pill, none under a queue sheet (it sits on the
  // composer), and the plain 4px when there is nothing to show.
  const ambientSync = syncStatus !== undefined ? syncStatus : syncing ? 'syncing' : null;
  const hasMachine = !!machine?.name.trim();
  const hasSurfaceContent = !!(
    defaultKey ||
    projectMembers ||
    relations ||
    onOpenBrowser ||
    onOpenIosSimulator ||
    onOpenAndroidEmulator ||
    ambientSync ||
    privateAccessStatus
  );
  const hasInfoBar = hasSurfaceContent || hasMachine;
  const hasQueue = Boolean(queue);
  const [queuePhase, setQueuePhase] = useState<QueueSlotPhase>(() =>
    hasQueue ? 'open' : 'closed'
  );
  const [queueHeight, setQueueHeight] = useState<number | 'auto'>(() => (hasQueue ? 'auto' : 0));
  const [queueVisible, setQueueVisible] = useState<boolean>(() => hasQueue);
  const [retainedQueue, setRetainedQueue] = useState<ReactNode>(() => queue ?? null);
  const queuePhaseRef = useRef<QueueSlotPhase>(queuePhase);
  const queueInnerRef = useRef<HTMLDivElement>(null);
  const queueSlotRef = useRef<HTMLDivElement>(null);
  const queueDidMountRef = useRef(false);
  const queueExitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queueFrameRef = useRef<number | null>(null);
  const queueRef = useRef<ReactNode>(queue);
  queueRef.current = queue;
  queuePhaseRef.current = queuePhase;

  const rawDockMaskId = useId();
  const dockMaskId = `info-bar-dock-mask-${rawDockMaskId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const dockRef = useRef<HTMLDivElement>(null);
  const dockContentRef = useRef<HTMLDivElement>(null);
  const dockMaskRectRef = useRef<SVGRectElement>(null);
  const dockStrokeSvgRef = useRef<SVGSVGElement>(null);
  const dockStrokeRectRef = useRef<SVGRectElement>(null);
  const dockDividerLineRef = useRef<SVGLineElement>(null);

  const lastMaskUrlRef = useRef<string | null>(null);
  const syncDockMaskGeometry = useCallback(
    (observedSize?: { width: number; height: number }) => {
      const dock = dockRef.current;
      const maskRect = dockMaskRectRef.current;
      const strokeSvg = dockStrokeSvgRef.current;
      const strokeRect = dockStrokeRectRef.current;
      const divider = dockDividerLineRef.current;
      const content = dockContentRef.current;
      if (!dock || !maskRect || !strokeSvg || !strokeRect || !divider || !content) return;
      let w = observedSize?.width ?? 0;
      let h = observedSize?.height ?? 0;
      if (w <= 0 || h <= 0) {
        const rect = dock.getBoundingClientRect();
        w = rect.width;
        h = rect.height;
      }
      if (w <= 0 || h <= 0) return;
      const r = Math.min(DOCK_RADIUS_PX, w / 2, h / 2);
      const rStroke = Math.max(0, r - 0.25);
      const qh = queueSlotRef.current ? queueSlotRef.current.offsetHeight : 0;

      maskRect.setAttribute('width', `${w}`);
      maskRect.setAttribute('height', `${h}`);
      maskRect.setAttribute('rx', `${r}`);
      maskRect.setAttribute('ry', `${r}`);

      strokeSvg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      strokeRect.setAttribute('x', '0.25');
      strokeRect.setAttribute('y', '0.25');
      strokeRect.setAttribute('width', `${Math.max(0, w - 0.5)}`);
      strokeRect.setAttribute('height', `${Math.max(0, h - 0.5)}`);
      strokeRect.setAttribute('rx', `${rStroke}`);
      strokeRect.setAttribute('ry', `${rStroke}`);

      divider.setAttribute('x1', '0');
      divider.setAttribute('x2', `${w}`);
      divider.setAttribute('y1', `${qh}`);
      divider.setAttribute('y2', `${qh}`);

      const maskUrl = `url(#${dockMaskId})`;
      if (lastMaskUrlRef.current !== maskUrl) {
        lastMaskUrlRef.current = maskUrl;
        content.style.mask = maskUrl;
        content.style.webkitMask = maskUrl;
        content.style.borderRadius = '0';
      }
    },
    [dockMaskId]
  );

  useLayoutEffect(() => {
    if (!hasInfoBar) return undefined;
    syncDockMaskGeometry();
    const dock = dockRef.current;
    if (!dock || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.borderBoxSize?.[0];
      if (box && box.inlineSize > 0 && box.blockSize > 0) {
        syncDockMaskGeometry({ width: box.inlineSize, height: box.blockSize });
      } else {
        syncDockMaskGeometry();
      }
    });
    observer.observe(dock);
    return () => observer.disconnect();
  }, [hasInfoBar, hasQueue, queuePhase, syncDockMaskGeometry]);

  const clearQueueMotionTimers = useCallback(() => {
    if (queueExitTimerRef.current !== null) {
      clearTimeout(queueExitTimerRef.current);
      queueExitTimerRef.current = null;
    }
    if (queueFrameRef.current !== null) {
      cancelAnimationFrame(queueFrameRef.current);
      queueFrameRef.current = null;
    }
  }, []);

  useEffect(() => clearQueueMotionTimers, [clearQueueMotionTimers]);

  useLayoutEffect(() => {
    if (!queueDidMountRef.current) {
      queueDidMountRef.current = true;
      return;
    }
    clearQueueMotionTimers();
    if (!hasInfoBar) {
      setQueuePhase(hasQueue ? 'open' : 'closed');
      setQueueHeight(hasQueue ? 'auto' : 0);
      setQueueVisible(hasQueue);
      setRetainedQueue(queueRef.current ?? null);
      return;
    }
    const reduced = prefersReducedMotion();
    const phase = queuePhaseRef.current;

    if (hasQueue) {
      setRetainedQueue(queueRef.current ?? null);
      if (reduced) {
        setQueuePhase('entering');
        setQueueHeight('auto');
        setQueueVisible(false);
        queueFrameRef.current = requestAnimationFrame(() => {
          queueFrameRef.current = null;
          setQueueVisible(true);
          queueExitTimerRef.current = setTimeout(() => {
            queueExitTimerRef.current = null;
            setQueuePhase('open');
          }, QUEUE_ENTER_MS + 32);
        });
        return;
      }
      if (phase === 'open') {
        setQueueHeight('auto');
        setQueueVisible(true);
        return;
      }
      // Enter or mid-flight reverse from exit: lock the current rendered height
      // first, then expand height and opacity together on the next frame.
      const currentHeight = queueSlotRef.current?.getBoundingClientRect().height ?? 0;
      setQueueHeight(currentHeight);
      setQueuePhase('entering');
      if (phase === 'closed') {
        setQueueVisible(false);
      }
      queueFrameRef.current = requestAnimationFrame(() => {
        queueFrameRef.current = null;
        const measured = queueInnerRef.current?.getBoundingClientRect().height ?? 0;
        setQueueHeight(measured);
        setQueueVisible(true);
        queueExitTimerRef.current = setTimeout(() => {
          queueExitTimerRef.current = null;
          setQueuePhase('open');
          setQueueHeight('auto');
        }, QUEUE_ENTER_MS + 32);
      });
      return;
    }

    if (phase === 'closed') {
      setRetainedQueue(null);
      setQueueHeight(0);
      setQueueVisible(false);
      return;
    }

    if (reduced) {
      setQueuePhase('exiting');
      setQueueHeight('auto');
      setQueueVisible(false);
      queueExitTimerRef.current = setTimeout(() => {
        queueExitTimerRef.current = null;
        setQueuePhase('closed');
        setQueueHeight(0);
        setRetainedQueue(null);
      }, QUEUE_EXIT_MS + 32);
      return;
    }

    // Lock the current pixel height before shrinking so `height: auto` never
    // snaps, and drop height + opacity together on the next frame.
    const startHeight =
      queueSlotRef.current?.getBoundingClientRect().height ??
      queueInnerRef.current?.getBoundingClientRect().height ??
      0;
    setQueueHeight(startHeight);
    setQueuePhase('exiting');
    queueFrameRef.current = requestAnimationFrame(() => {
      queueFrameRef.current = null;
      setQueueHeight(0);
      setQueueVisible(false);
      queueExitTimerRef.current = setTimeout(() => {
        queueExitTimerRef.current = null;
        setQueuePhase('closed');
        setRetainedQueue(null);
      }, QUEUE_EXIT_MS + 32);
    });
  }, [clearQueueMotionTimers, hasInfoBar, hasQueue]);

  useEffect(() => {
    if (queue) {
      setRetainedQueue(queue);
    }
  }, [queue]);

  if (!hasInfoBar) {
    return queue || hasRoostHistorySyncNotice(historySync) ? (
      <div
        data-info-bar-flush={queue ? '' : undefined}
        {...stylex.props(
          styles.bar,
          Boolean(queue) && styles.barFlush,
          protectFromEdgeBackZone && styles.barEdgeGuard
        )}
      >
        <ConversationColumn>
          {historySync && <RoostHistorySyncIndicator state={historySync} />}
          {queue ? <div {...stylex.props(styles.queueSheet)}>{queue}</div> : null}
        </ConversationColumn>
      </div>
    ) : (
      <div aria-hidden="true" {...stylex.props(styles.barSpacer)} />
    );
  }

  // Derived, never null while any item is present: if the staged item's data
  // disappeared (goal dismissed, machine back online), fall back to the
  // default item — the rightmost slot is always occupied.
  const stagedKey = stage !== null && present[stage] ? stage : defaultKey;

  const renderItem = (key: InfoBarItemKey, mode: 'cluster' | 'stage') => {
    const itemMode =
      mode === 'cluster'
        ? ({ mode: 'cluster', onPromote: () => setStage(key) } as const)
        : ({ mode: 'stage' } as const);
    switch (key) {
      case 'status':
        return status ? (
          <StatusChip
            key={key}
            state={status}
            onWakeCloudMachine={onWakeCloudMachine}
            {...itemMode}
          />
        ) : null;
      case 'goal':
        return hasGoal && goal ? (
          <GoalChip
            key={key}
            goal={goal}
            commands={goalCommands}
            pendingCommand={goalPendingCommand}
            onGoalCommand={onGoalCommand}
            onDismiss={onGoalDismiss}
            {...itemMode}
          />
        ) : null;
      case 'schedule':
        return hasSchedule ? (
          <ScheduleChip
            key={key}
            tasks={scheduledTasks}
            associatedSchedules={associatedSchedules}
            {...itemMode}
          />
        ) : null;
      case 'scheduleSource':
        return scheduleSource ? (
          <ScheduleSourceChip
            key={key}
            title={scheduleSource.title}
            onOpen={scheduleSource.onOpen}
            {...itemMode}
          />
        ) : null;
      case 'context':
        return hasContext ? (
          <ContextChip
            key={key}
            projectName={projectName}
            branch={branch}
            workspaceLocation={workspaceLocation}
            pr={pr}
            onOpenPr={onOpenPr}
            prHistory={prHistory}
            onOpenHistoryPr={onOpenHistoryPr}
            prLinks={prLinks}
            actions={contextActions}
            autoDelivery={autoDeliveryAction}
            onOpenAllChanges={onOpenAllChanges}
            diffStat={diffStat}
            prCiRuns={prCiRuns}
            prCiSource={prCiSource}
            prCiNotice={prCiNotice}
            onOpenPrCiRun={onOpenPrCiRun}
            prCiState={prCiState}
            {...itemMode}
          />
        ) : null;
      default:
        return null;
    }
  };

  const clusterKeys = (['status', 'goal', 'schedule', 'scheduleSource', 'context'] as const).filter(
    (key) => present[key] && key !== stagedKey
  );
  const clusterNonEmpty =
    hasMachine ||
    clusterKeys.length > 0 ||
    !!projectMembers ||
    !!relations ||
    !!onOpenBrowser ||
    !!onOpenIosSimulator ||
    !!onOpenAndroidEmulator;

  const renderedQueue = queue ?? (queuePhase === 'exiting' ? retainedQueue : null);
  const hasUnifiedDock = hasQueue || queuePhase !== 'closed';
  const queueDockVisualActive = queueVisible && hasUnifiedDock;
  const queueAnimating = queuePhase === 'entering' || queuePhase === 'exiting';

  const surfaceStyleProps = stylex.props(
    styles.surface,
    hasUnifiedDock ? styles.surfaceDocked : composerSurfaceStyles.infoBarElevation,
    hasMachine && styles.surfaceWithMachine
  );
  const surfaceProps = {
    ...surfaceStyleProps,
    className: cn(surfaceStyleProps.className, INFO_BAR_TEXT_CLASS),
  };

  const barProps = stylex.props(styles.bar, protectFromEdgeBackZone && styles.barEdgeGuard);
  const privateAccessButtonProps = stylex.props(styles.privateAccessButton);
  const privateAccessLabelProps = stylex.props(styles.privateAccessLabel);

  const infoBarSurfaceNode = (
    <div data-info-bar-surface="" {...surfaceProps}>
      {hasMachine && machine ? (
        <SessionMachineInfo
          key={machine.machineId}
          machine={machine}
          compact={compactMachineInfo}
          onWake={onWakeCloudMachine}
        />
      ) : null}
      {privateAccessStatus ? (
        <button
          type="button"
          {...privateAccessButtonProps}
          title={privateAccessStatus.description}
          aria-label={privateAccessStatus.description}
          onClick={privateAccessStatus.onAction}
        >
          <LockKeyhole {...stylex.props(styles.privateAccessGlyph)} aria-hidden="true" />
          <span
            {...privateAccessLabelProps}
            className={cn(
              privateAccessLabelProps.className,
              compactMachineInfo && stylex.props(styles.compactPrivateLabel).className
            )}
          >
            {privateAccessStatus.label}
          </span>
        </button>
      ) : null}
      {privateAccessStatus &&
      (clusterKeys.length > 0 ||
        projectMembers ||
        relations ||
        onOpenBrowser ||
        onOpenIosSimulator ||
        onOpenAndroidEmulator ||
        stagedKey) ? (
        <span aria-hidden="true" {...stylex.props(styles.divider)} />
      ) : null}
      {clusterKeys.map((key) => renderItem(key, 'cluster'))}
      {/* Repositories, Relations and Browser are plain actions with no stage form. */}
      {projectMembers}
      {relations}
      {onOpenBrowser ? (
        <ActionChip
          icon={MonitorPlay}
          label={t('sessions.browser.openPreview', 'Open preview')}
          textClassName={stylex.props(styles.previewActionInk).className}
          onAction={onOpenBrowser}
        />
      ) : null}
      {onOpenIosSimulator && onOpenAndroidEmulator ? (
        <PopoverActionChip
          sizing="content"
          icon={Smartphone}
          label={`${t('sessions.detailTabs.iosSimulator', 'iOS Simulator')} / ${t('sessions.detailTabs.androidEmulator', 'Android Emulator')}`}
          content={(close) => (
            <div {...stylex.props(styles.simulatorChoices)}>
              <Button
                variant="ghost"
                onClick={() => {
                  close();
                  onOpenIosSimulator();
                }}
              >
                {t('sessions.detailTabs.iosSimulator', 'iOS Simulator')}
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  close();
                  onOpenAndroidEmulator();
                }}
              >
                {t('sessions.detailTabs.androidEmulator', 'Android Emulator')}
              </Button>
            </div>
          )}
        />
      ) : onOpenIosSimulator || onOpenAndroidEmulator ? (
        <ActionChip
          icon={Smartphone}
          label={
            onOpenIosSimulator
              ? t('sessions.detailTabs.iosSimulator', 'iOS Simulator')
              : t('sessions.detailTabs.androidEmulator', 'Android Emulator')
          }
          textClassName={stylex.props(styles.previewActionInk).className}
          onAction={(onOpenIosSimulator ?? onOpenAndroidEmulator)!}
        />
      ) : null}
      {/* The divider is what marks the staged item as active (the stage
          icon has no highlight bg), so it must stay clearly visible —
          plain bg-border melts into the pill in light theme. */}
      {stagedKey && clusterNonEmpty ? (
        <span aria-hidden="true" {...stylex.props(styles.divider)} />
      ) : null}
      {/* key remounts the stage per item so any open popover state resets
          on hand-off. */}
      {stagedKey ? (
        <div key={stagedKey} {...stylex.props(styles.stage)}>
          {renderItem(stagedKey, 'stage')}
        </div>
      ) : null}
      {/* Ambient sync state hugs the right edge, outside the
          cluster/stage model. Under squeeze the label yields first
          (spinner stays) so the stage's diffstat never clips. In
          sync-only mode nothing else consumes the row's free space, so
          ml-auto keeps the spinner pinned right; with a stage present
          its flex-1 has already eaten the space (no-op). */}
      {ambientSync ? (
        <span {...stylex.props(styles.ambientSync)}>
          <SessionSyncingIndicator
            variant={ambientSync}
            labelClassName={stylex.props(styles.ambientSyncLabel).className}
          />
        </span>
      ) : null}
    </div>
  );

  return (
    <div {...barProps}>
      {/* Same centered width as the composer content, so the dock and the
          input box share edges. */}
      <ConversationColumn>
        {historySync && <RoostHistorySyncIndicator state={historySync} />}
        <div
          ref={dockRef}
          data-info-bar-dock={hasUnifiedDock ? 'unified' : undefined}
          {...stylex.props(styles.unifiedDock)}
        >
          <svg aria-hidden="true" {...stylex.props(styles.unifiedDockMaskDefs)}>
            <defs>
              <mask id={dockMaskId}>
                <rect
                  ref={dockMaskRectRef}
                  x="0"
                  y="0"
                  width="0"
                  height="0"
                  rx={DOCK_RADIUS_PX}
                  ry={DOCK_RADIUS_PX}
                  fill="white"
                />
              </mask>
            </defs>
          </svg>
          <div ref={dockContentRef} {...stylex.props(styles.unifiedDockContent)}>
            <div
              ref={queueSlotRef}
              aria-hidden={!hasQueue || undefined}
              {...stylex.props(styles.unifiedQueueSlot)}
              style={{
                height: queueHeight,
                pointerEvents: hasQueue ? undefined : 'none',
                transitionDuration: queueAnimating
                  ? `${queuePhase === 'entering' ? QUEUE_ENTER_MS : QUEUE_EXIT_MS}ms`
                  : undefined,
                transitionTimingFunction: queueAnimating
                  ? queuePhase === 'entering'
                    ? QUEUE_ENTER_EASE
                    : QUEUE_EXIT_EASE
                  : undefined,
              }}
            >
              {queueAnimating ? (
                <div aria-hidden="true" {...stylex.props(styles.unifiedQueueTopFeather)} />
              ) : null}
              {renderedQueue ? (
                <div
                  ref={queueInnerRef}
                  {...stylex.props(styles.unifiedQueueInner)}
                  style={{
                    opacity: queueVisible ? 1 : 0,
                    transitionDuration: queueAnimating
                      ? `${queuePhase === 'entering' ? QUEUE_ENTER_MS : QUEUE_EXIT_MS}ms`
                      : undefined,
                    transitionTimingFunction: queueAnimating
                      ? queuePhase === 'entering'
                        ? QUEUE_ENTER_EASE
                        : QUEUE_EXIT_EASE
                      : undefined,
                  }}
                >
                  <QueueDockContext.Provider value="infobar">
                    {renderedQueue}
                  </QueueDockContext.Provider>
                </div>
              ) : null}
            </div>
            {infoBarSurfaceNode}
          </div>
          <svg
            ref={dockStrokeSvgRef}
            aria-hidden="true"
            preserveAspectRatio="none"
            {...stylex.props(
              styles.unifiedDockStroke,
              queueDockVisualActive && styles.unifiedDockStrokeActive
            )}
          >
            <rect ref={dockStrokeRectRef} {...stylex.props(styles.unifiedDockOuterPath)} />
            <line ref={dockDividerLineRef} {...stylex.props(styles.unifiedDockDividerLine)} />
          </svg>
        </div>
      </ConversationColumn>
    </div>
  );
}
