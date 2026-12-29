import {
  Fragment,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Tooltip } from '@lody/ui/tooltip';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { DEFAULT_HOME_BOARD, type HomeBoard } from '@/lib/home-board';
import type { HomeNowModel } from '@/lib/home-now';
import { HOME_NOW_COLUMN, layoutHomeNow, solveHomeNowColumn } from '@/lib/home-now-layout';
import type { HomeWeekAgent, HomeWeekModel } from '@/lib/home-week';
import { LANDING_STAGE_BREATHING_PX, LandingStageContext, useLandingRoom } from '../landing-stage';
import { NowBoard, NowSummary, homeNowTotals } from './now-board';
import { canAnimateElement, type AgentIconRenderer, type UsageProps } from './tiles';
import { WeekBento, WeekSummary } from './week-bento';

const MOTION = '@media (prefers-reduced-motion: no-preference)';
const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';
const ENTER_MS = 150;
const EXIT_MS = 100;
const SLIDE_PX = 10;

const styles = stylex.create({
  dashboard: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    margin: 0,
    padding: 0,
  },
  /*
   * The line never changes width with the state: both segments always carry their summaries
   * and the fold control keeps its place, so every press lands where the last one did.
   */
  line: {
    position: 'relative',
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    minHeight: '28px',
  },
  /* One shared pill sitting behind the segments; glides across on board switch and fades in/out
     on unfold/fold without ever dropping the buttons' own hover state or blocking pointers. */
  pill: {
    position: 'absolute',
    top: 0,
    left: 0,
    zIndex: 0,
    contain: 'layout style paint',
    pointerEvents: 'none',
    opacity: 0,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.secondaryBackground,
  },
  segment: {
    position: 'relative',
    zIndex: 1,
    boxSizing: 'border-box',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    height: '28px',
    margin: 0,
    paddingInline: '10px',
    borderWidth: 0,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 2px ${colors.accent}` },
    outlineStyle: 'none',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: 1,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    color: colors.label,
    cursor: 'pointer',
    transitionProperty: { default: 'none', [MOTION]: 'background-color, transform' },
    transitionDuration: '120ms',
    transitionTimingFunction: 'ease-out',
    transform: {
      default: 'none',
      ':active': { default: 'none', [MOTION]: 'scale(0.985)' },
    },
    ':focus-visible': { boxShadow: 'none' },
  },
  /* The open board's segment sits over the shared pill rather than painting a second fill. */
  segmentOpen: { backgroundColor: { default: 'transparent', ':hover': 'transparent' } },
  segmentLabel: {
    color: colors.secondaryLabel,
    transitionProperty: { default: 'none', [MOTION]: 'color' },
    transitionDuration: '140ms',
    transitionTimingFunction: 'ease',
  },
  segmentLabelOpen: { color: colors.label },
  end: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    height: '28px',
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
  /* A hairline keeps the two summaries two phrases; beside the pill it is not needed, but it
     keeps its width so nothing after it moves. */
  divider: {
    position: 'relative',
    zIndex: 1,
    flexShrink: 0,
    width: '1px',
    height: '12px',
    backgroundColor: colors.separator,
    transitionProperty: { default: 'none', [MOTION]: 'opacity' },
    transitionDuration: '140ms',
    transitionTimingFunction: 'ease',
  },
  dividerHidden: { opacity: 0 },
  slot: {
    position: 'relative',
    width: '100%',
  },
  slotInlineOpen: {
    marginTop: space[1.5],
  },
  /* On the landing stage the board hangs out of flow under the line, so folding, unfolding, and
     switching boards never shift the heading or line unless the window is too short to fit it. */
  slotFloating: {
    position: 'absolute',
    top: `calc(100% + ${space[1.5]})`,
    left: 0,
    right: 0,
  },
  board: {
    position: 'relative',
    transformOrigin: 'top center',
  },
  exitLayer: {
    position: 'absolute',
    insetBlockStart: 0,
    insetInline: 0,
    pointerEvents: 'none',
  },
});

/**
 * One row of a "now" list in pixels, for an interface font size: the row is 1.9em of the
 * footnote size (12/14 of the interface size) plus the 1px between rows. A tile's title is
 * about two rows (`homeNowBlockHeight`).
 */
function nowRowPx(uiFontPx: number): number {
  return (uiFontPx * 12 * 1.9) / 14 + 1;
}

/** The gaps between the tiles of one column, which `homeNowBlockHeight` does not count. */
const NOW_COLUMN_GAPS_PX = 3 * 6;
/** The gap between the line and the open board (`space[1.5]`). */
const BOARD_GAP_PX = 6;
/** The line itself: what the dashboard is, folded. */
const LINE_PX = 28;
/**
 * The line and the gap under it: fixed, so the board's room is the same whether or not it is
 * shown (measuring the board itself would hand a folded board the gap and fold it again).
 */
const LINE_AND_GAP_PX = LINE_PX + BOARD_GAP_PX;

/**
 * Keep up to two rows of air below a busy board when the stage has only just enough room for
 * more content. Twelve rows still hold the usage tile and one row from every non-empty list, so
 * the reserve never makes an otherwise viable board fold. Once the stage can hold the board's
 * natural maximum, this has no effect.
 */
const NOW_COMPACT_ROW_RESERVE = 2;
const NOW_COMPACT_MIN_ROWS = 12;

function compactNowRows(rows: number): number {
  if (rows <= NOW_COMPACT_MIN_ROWS) return rows;
  return Math.max(NOW_COMPACT_MIN_ROWS, rows - NOW_COMPACT_ROW_RESERVE);
}

/**
 * How far the folded heading and line sit above the stage's middle, as a share of the stage's
 * free space. Sitting 10% above exact centre reads optically balanced over the docked composer
 * and leaves enough room under the line for both boards to fold, unfold, and switch with zero
 * layout shift on normal desktop windows.
 */
const HOME_FOLDED_LIFT = 0.1;

/**
 * Bottom margin on `<section>` when inside the landing stage (`free != null`). Because the open
 * board hangs out of flow under the line, keeping this margin equal to the folded reserve holds
 * the heading and line completely still whenever the board fits below them. Only when a short
 * window leaves less room than the open board needs does the margin grow — lifting the group
 * just enough to preserve breathing space, or matching the board's full height when the stage
 * must scroll.
 */
function boardSpacerPx(free: number | null, below: number): number {
  if (free == null) return 0;
  const span = free + LANDING_STAGE_BREATHING_PX - LINE_PX;
  const reserve = Math.max(0, Math.floor(2 * HOME_FOLDED_LIFT * span));
  if (below <= 0) return reserve;
  const total = below + LANDING_STAGE_BREATHING_PX;
  return Math.max(reserve, Math.min(2 * total - span, total));
}

type PillRect = { x: number; y: number; width: number; height: number };

function pillFrame(rect: PillRect): { transform: string; width: string; height: string } {
  return {
    transform: `translate3d(${rect.x}px, ${rect.y}px, 0)`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
  };
}

function samePillRect(a: PillRect | null, b: PillRect): boolean {
  return a != null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function measureSegmentRect(button: HTMLElement): PillRect {
  return {
    x: button.offsetLeft,
    y: button.offsetTop,
    width: button.offsetWidth,
    height: button.offsetHeight,
  };
}

function sanitizeExitClone(source: HTMLElement, topOffsetPx: number): HTMLElement {
  // `cloneNode(true)` on an HTMLElement returns an HTMLElement, typed as `Node` by DOM lib.
  const clone = source.cloneNode(true) as HTMLElement;
  clone.removeAttribute('id');
  clone.removeAttribute('data-testid');
  clone.style.animation = 'none';
  if (topOffsetPx !== 0) clone.style.top = `${topOffsetPx}px`;
  for (const node of clone.querySelectorAll('*')) {
    node.removeAttribute('id');
    node.removeAttribute('data-testid');
    // Freeze first-visit CSS keyframe bars/wall at their resting state instead of replaying from 0.
    if (node instanceof HTMLElement) node.style.animation = 'none';
  }
  return clone;
}

/**
 * The new-chat page above the composer: a line with one segment per board, and under it the
 * open board, either what the agents are doing now or the last seven days. Pressing the other
 * segment swaps them; pressing the open one, or the control at the end, folds it into the line,
 * where every segment shows its summary. A pure picture of its props (the open board is
 * controlled when `board` is passed); `HomeDashboardHost` supplies the real ones.
 *
 * On the landing stage the board hangs out of flow under the line while `<section>` keeps a
 * constant reserve margin (`HOME_FOLDED_LIFT`). Whenever the board fits below the line — which
 * covers folded, quiet, week, and busy states on desktop windows — the heading and line stay at
 * the exact same pixel with zero layout shift. Only on a short window where the open board would
 * crowd the composer does the margin expand to lift the group smoothly, or let the stage scroll
 * when even the lifted stage is shorter than a forced-open board.
 *
 * All transitions run on live DOM nodes via the Web Animations API (boards animate `transform`
 * and `opacity`; the layout-contained shared pill glides `transform` and `width`): no
 * full-document View Transition snapshots, no `flushSync`, no pointer-event lock, and every
 * toggle is immediately interruptible.
 */
export function HomeDashboard({
  board,
  defaultBoard = DEFAULT_HOME_BOARD,
  onBoardChange,
  now,
  week,
  agentLabel,
  agentIcon,
  nowMs,
  onOpenSession,
  animate = true,
  ...usage
}: UsageProps & {
  /** The open board, or `null` with everything folded. Passed, it is the caller's. */
  board?: HomeBoard | null;
  defaultBoard?: HomeBoard | null;
  onBoardChange?: (board: HomeBoard | null) => void;
  now: HomeNowModel;
  week: HomeWeekModel;
  agentLabel: (agent: HomeWeekAgent) => string;
  agentIcon?: AgentIconRenderer;
  /** The moment ages and resets are counted from. */
  nowMs: number;
  onOpenSession?: (sessionId: string) => void;
  /** Roll the week's numbers up and wave the attention hand once on first show. Off for tests and still frames. */
  animate?: boolean;
}) {
  const { t } = useTranslation();
  const boardId = useId();
  const [ownBoard, setOwnBoard] = useState<HomeBoard | null>(defaultBoard);
  const open = board === undefined ? ownBoard : board;

  const [lastOpen, setLastOpen] = useState<HomeBoard>(open ?? DEFAULT_HOME_BOARD);

  const landing = useContext(LandingStageContext);
  const sectionRef = useRef<HTMLElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const segmentRefs = useRef<Partial<Record<HomeBoard, HTMLButtonElement | null>>>({});
  const boardRef = useRef<HTMLDivElement>(null);
  const exitLayerRef = useRef<HTMLDivElement>(null);
  const dashboardRoom = useLandingRoom(sectionRef);
  const room = dashboardRoom == null ? null : Math.max(0, dashboardRoom - LINE_AND_GAP_PX);
  const [uiFontPx, setUiFontPx] = useState(14);
  const rowsRoom =
    room == null ? null : Math.floor((room - NOW_COLUMN_GAPS_PX) / nowRowPx(uiFontPx));
  // Cache each board's measured height separately so unfolding one board never reuses the other's.
  const [boardHeights, setBoardHeights] = useState<Record<HomeBoard, number | null>>({
    now: null,
    week: null,
  });
  // Rows taken back after the board measured taller than its room, for the room they were
  // measured in (the row arithmetic is close, not exact).
  const [slack, setSlack] = useState({ room, rows: 0 });
  const slackRows = slack.room === room ? slack.rows : 0;
  // A short stage keeps a small reserve below the board once the minimum busy layout fits
  // rather than turning every spare pixel into another session row.
  const preferredRows = rowsRoom == null ? null : compactNowRows(rowsRoom);
  const maxRows = preferredRows == null ? undefined : Math.max(0, preferredRows - slackRows);
  // Which arrangement the board speaks with, remembered here rather than in the board so the
  // fold's fit check and the board's own layout never disagree.
  const nowTotals = homeNowTotals(now);
  const previousColumn = useRef(HOME_NOW_COLUMN);
  const nowColumn = solveHomeNowColumn(
    nowTotals,
    usage.usage != null,
    maxRows,
    previousColumn.current
  );
  useLayoutEffect(() => {
    previousColumn.current = nowColumn;
  }, [nowColumn]);
  const nowFits = layoutHomeNow(nowTotals, usage.usage != null, maxRows, nowColumn).fits;

  const [forced, setForced] = useState(false);
  if (forced && nowFits) setForced(false);
  const shown = open === 'now' && !nowFits && !forced ? null : open;

  const activeHeight = shown != null ? boardHeights[shown] : null;
  const below = shown != null && activeHeight != null ? BOARD_GAP_PX + activeHeight : 0;
  const margin = boardSpacerPx(dashboardRoom, below);

  // Mark a board seen only when transitioning away from it, so live updates during its first
  // visit never cut off count-ups or first-reveal meter fills mid-flight.
  const [seenBoards, setSeenBoards] = useState<ReadonlySet<HomeBoard>>(() => new Set());
  const animateNow = animate && !seenBoards.has('now');
  const animateWeek = animate && !seenBoards.has('week');

  // Measure the open board's height (and react to live content changes via ResizeObserver) so
  // compact-window fitting and short-stage bottom spacing stay exact.
  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (!section) return undefined;
    const size = Number.parseFloat(getComputedStyle(section).getPropertyValue('--ui-font-size'));
    if (Number.isFinite(size) && size > 0) setUiFontPx(size);
    const boardElement = boardRef.current;
    if (!shown || !boardElement) return undefined;
    const measure = () => {
      const height = boardElement.offsetHeight;
      if (height > 0) {
        setBoardHeights((current) =>
          current[shown] === height ? current : { ...current, [shown]: height }
        );
      }
      if (shown === 'now' && nowFits && room != null && height > room) {
        setSlack((current) =>
          current.room === room ? { room, rows: current.rows + 1 } : { room, rows: 1 }
        );
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(boardElement);
    return () => observer.disconnect();
  }, [room, shown, nowFits, maxRows]);

  const prevShownRef = useRef<HomeBoard | null>(shown);
  const enterAnimRef = useRef<Animation | null>(null);
  const exitAnimRef = useRef<Animation | null>(null);
  const pillAnimRef = useRef<Animation | null>(null);
  const pillRectRef = useRef<PillRect | null>(null);
  const groupAnimRef = useRef<Animation | null>(null);
  const lineTopBeforeToggleRef = useRef<number | null>(null);

  // On short windows where the open board genuinely exceeds the space below the folded line,
  // FLIP-glide `landing.group` as one rigid piece. Runs before pill DOM writes so the layout
  // read never forces a style flush; `lineTopBeforeToggleRef` is cleared post-paint so multi-pass
  // `boardHeights`/`slack` measurements settle onto the final target cleanly.
  useLayoutEffect(() => {
    const beforeTop = lineTopBeforeToggleRef.current;
    if (beforeTop == null) return;
    const line = lineRef.current;
    const group = landing?.group ?? null;
    if (!line || !group || !canAnimateElement(group)) return;
    groupAnimRef.current?.cancel();
    groupAnimRef.current = null;
    const afterTop = line.getBoundingClientRect().top;
    const deltaY = beforeTop - afterTop;
    if (Math.abs(deltaY) < 0.5) return;
    groupAnimRef.current = group.animate(
      [{ transform: `translate3d(0, ${deltaY}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
      { duration: ENTER_MS, easing: EASE_OUT }
    );
  }, [margin, landing]);

  // Sync the shared sliding pill and animate the incoming board in one layout effect so
  // `prevShownRef` is read and updated in one place.
  useLayoutEffect(() => {
    const previousShown = prevShownRef.current;
    prevShownRef.current = shown;

    const pill = pillRef.current;
    const line = lineRef.current;
    let resizeObserver: ResizeObserver | undefined;

    if (pill && line) {
      const place = (rect: PillRect) => {
        Object.assign(pill.style, pillFrame(rect));
      };

      let previousRect = pillRectRef.current;
      let startOpacity: number | null = null;
      if (pillAnimRef.current?.playState === 'running') {
        const computed = getComputedStyle(pill);
        const opacity = Number.parseFloat(computed.opacity);
        if (Number.isFinite(opacity)) startOpacity = opacity;
        if (typeof DOMMatrix === 'function') {
          const matrix = new DOMMatrix(computed.transform);
          const width = Number.parseFloat(computed.width);
          const height = Number.parseFloat(computed.height);
          if (Number.isFinite(width) && Number.isFinite(height)) {
            previousRect = { x: matrix.m41, y: matrix.m42, width, height };
          }
        }
      }

      const targetButton = shown ? (segmentRefs.current[shown] ?? null) : null;
      const nextRect = targetButton ? measureSegmentRect(targetButton) : null;

      pillAnimRef.current?.cancel();
      pillAnimRef.current = null;

      if (nextRect) {
        place(nextRect);
        pill.style.opacity = '1';
        pillRectRef.current = nextRect;
        if (canAnimateElement(pill)) {
          if (previousShown != null && previousShown !== shown && previousRect) {
            const fromFrame =
              previousRect.height === nextRect.height
                ? {
                    transform: pillFrame(previousRect).transform,
                    width: pillFrame(previousRect).width,
                  }
                : pillFrame(previousRect);
            const toFrame =
              previousRect.height === nextRect.height
                ? { transform: pillFrame(nextRect).transform, width: pillFrame(nextRect).width }
                : pillFrame(nextRect);
            pillAnimRef.current = pill.animate([fromFrame, toFrame], {
              duration: ENTER_MS,
              easing: EASE_OUT,
            });
          } else if (previousShown == null) {
            pillAnimRef.current = pill.animate([{ opacity: startOpacity ?? 0 }, { opacity: 1 }], {
              duration: EXIT_MS,
              easing: EASE_OUT,
            });
          }
        }
      } else {
        if (previousRect) place(previousRect);
        pill.style.opacity = '0';
        if (previousShown != null && canAnimateElement(pill)) {
          pillAnimRef.current = pill.animate([{ opacity: startOpacity ?? 1 }, { opacity: 0 }], {
            duration: EXIT_MS,
            easing: EASE_OUT,
          });
        }
      }

      // Observe both segments as well as the line: centered siblings changing width (e.g.
      // "All caught up" -> 3 counters) shift the active segment's offsetLeft without resizing it.
      if (typeof ResizeObserver !== 'undefined' && targetButton) {
        resizeObserver = new ResizeObserver(() => {
          const updated = measureSegmentRect(targetButton);
          if (samePillRect(pillRectRef.current, updated)) return;
          pillRectRef.current = updated;
          place(updated);
        });
        resizeObserver.observe(line);
        for (const button of Object.values(segmentRefs.current)) {
          if (button) resizeObserver.observe(button);
        }
      }
    }

    enterAnimRef.current?.cancel();
    enterAnimRef.current = null;

    const boardElement = boardRef.current;
    if (shown && boardElement && previousShown !== shown && canAnimateElement(boardElement)) {
      if (previousShown == null) {
        enterAnimRef.current = boardElement.animate(
          [
            { opacity: 0, transform: 'translate3d(0, -4px, 0) scale(0.994)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
          ],
          { duration: ENTER_MS, easing: EASE_OUT }
        );
      } else {
        const dx = shown === 'week' ? SLIDE_PX : -SLIDE_PX;
        enterAnimRef.current = boardElement.animate(
          [
            { opacity: 0, transform: `translate3d(${dx}px, 0, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: ENTER_MS, easing: EASE_OUT }
        );
      }
    }

    return () => resizeObserver?.disconnect();
  }, [shown]);

  // Clear the toggle anchor after paint so all synchronous layout passes can reuse it, while a
  // later window resize never replays a stale FLIP.
  useEffect(() => {
    lineTopBeforeToggleRef.current = null;
  }, [shown, margin]);

  useEffect(
    () => () => {
      enterAnimRef.current?.cancel();
      exitAnimRef.current?.cancel();
      pillAnimRef.current?.cancel();
      groupAnimRef.current?.cancel();
    },
    []
  );

  const show = (next: HomeBoard | null) => {
    // Ignore clicks on a read-only controlled board so we never spawn an orphan exit clone.
    if (board !== undefined && !onBoardChange) return;

    lineTopBeforeToggleRef.current = lineRef.current?.getBoundingClientRect().top ?? null;

    // Clone the outgoing board DOM node directly into the static exit layer so folding and
    // switching never remount a second React subtree or flash unmeasured layout.
    exitAnimRef.current?.cancel();
    exitAnimRef.current = null;
    const exitLayer = exitLayerRef.current;
    exitLayer?.replaceChildren();

    const outgoing = boardRef.current;
    if (shown != null && next !== shown) {
      setSeenBoards((current) => {
        if (current.has(shown)) return current;
        const updated = new Set(current);
        updated.add(shown);
        return updated;
      });
      if (exitLayer && canAnimateElement(outgoing)) {
        // Standalone fold drops `slotInlineOpen`'s 6px top margin immediately; offset the clone so
        // it stays anchored while fading out.
        const topOffsetPx = dashboardRoom == null && next == null ? BOARD_GAP_PX : 0;
        const clone = sanitizeExitClone(outgoing, topOffsetPx);
        exitLayer.appendChild(clone);
        const keyframes: Keyframe[] =
          next == null
            ? [
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                { opacity: 0, transform: 'translate3d(0, -3px, 0) scale(0.996)' },
              ]
            : [
                { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                {
                  opacity: 0,
                  transform: `translate3d(${next === 'week' ? -SLIDE_PX : SLIDE_PX}px, 0, 0)`,
                },
              ];
        const anim = clone.animate(keyframes, {
          duration: EXIT_MS,
          easing: EASE_OUT,
          fill: 'forwards',
        });
        exitAnimRef.current = anim;
        void anim.finished
          .then(() => {
            clone.remove();
          })
          .catch(() => {
            clone.remove();
          });
      }
    }

    if (next) setLastOpen(next);
    setForced(next === 'now' && !nowFits);
    if (board === undefined) setOwnBoard(next);
    onBoardChange?.(next);
  };

  // Escape folds the open board from wherever the landing's focus then sits:
  // the board is a transient surface raised by one press, so one press takes
  // it back. Text fields keep their own Escape, an open dialog or menu stops
  // it before the window sees it, and the "now" board's drill-down has
  // already taken it (prevented) to fold back one level, not away.
  const showRef = useRef(show);
  useLayoutEffect(() => {
    showRef.current = show;
  });
  useEffect(() => {
    if (shown == null) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest(
          'input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]'
        )
      ) {
        return;
      }
      const section = sectionRef.current;
      // The line keeps its own focus; a held focus ring would only repaint.
      // When the fold removes the focused element with the board (a "now"
      // row), rescue it onto the fold control, which does outlive the board.
      const focusLost = boardRef.current?.contains(document.activeElement) === true;
      event.preventDefault();
      showRef.current(null);
      if (focusLost) {
        section
          ?.querySelector<HTMLButtonElement>('[data-testid="home-dashboard-fold"]')
          ?.focus({ preventScroll: true });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shown]);

  const segments: { id: HomeBoard; label: string; summary: ReactNode }[] = [
    {
      id: 'now',
      label: t('home.board.now', 'Now'),
      summary: <NowSummary model={now} animate={animate} />,
    },
    {
      id: 'week',
      label: t('home.board.week', 'Last 7 days'),
      summary: <WeekSummary model={week} />,
    },
  ];
  const endAction = shown
    ? t('home.board.fold', 'Fold into one line')
    : t('home.board.unfold', 'Unfold');
  const floatingOnStage = dashboardRoom != null;

  return (
    <section
      ref={sectionRef}
      aria-label={t('home.board.title', 'Your agents at a glance')}
      data-testid="home-dashboard"
      data-auto-folded={(open != null && shown == null) || undefined}
      {...stylex.props(styles.dashboard)}
      style={margin !== 0 ? { marginBottom: margin } : undefined}
    >
      <div ref={lineRef} data-testid="home-dashboard-line" {...stylex.props(styles.line)}>
        <span ref={pillRef} aria-hidden="true" data-home-pill="" {...stylex.props(styles.pill)} />
        {segments.map((segment, index) => {
          const isOpen = shown === segment.id;
          return (
            <Fragment key={segment.id}>
              {index > 0 ? (
                <i
                  aria-hidden="true"
                  {...stylex.props(styles.divider, shown != null && styles.dividerHidden)}
                />
              ) : null}
              <button
                ref={(node) => {
                  segmentRefs.current[segment.id] = node;
                }}
                type="button"
                data-segment={segment.id}
                aria-expanded={isOpen}
                aria-controls={isOpen ? boardId : undefined}
                onClick={() => show(isOpen ? null : segment.id)}
                {...stylex.props(styles.segment, isOpen && styles.segmentOpen)}
              >
                <span {...stylex.props(styles.segmentLabel, isOpen && styles.segmentLabelOpen)}>
                  {segment.label}
                </span>
                {/* Open or folded, the summary stays, so the segments never change width. */}
                {segment.summary}
              </button>
            </Fragment>
          );
        })}
        <span data-testid="home-dashboard-fold-slot" {...stylex.props(styles.end)}>
          <Tooltip.Root>
            <Tooltip.Trigger
              data-testid="home-dashboard-fold"
              aria-label={endAction}
              aria-expanded={shown != null}
              aria-controls={shown ? boardId : undefined}
              onClick={() => show(shown ? null : lastOpen)}
              render={<Button variant="ghost" size="mini" icon />}
            >
              {shown ? (
                <ChevronsDownUp aria-hidden="true" />
              ) : (
                <ChevronsUpDown aria-hidden="true" />
              )}
            </Tooltip.Trigger>
            <Tooltip.Content side="top">{endAction}</Tooltip.Content>
          </Tooltip.Root>
        </span>
      </div>

      <div
        data-testid="home-dashboard-slot"
        {...stylex.props(
          styles.slot,
          floatingOnStage ? styles.slotFloating : shown != null && styles.slotInlineOpen
        )}
      >
        <div ref={exitLayerRef} aria-hidden="true" inert {...stylex.props(styles.exitLayer)} />
        {shown != null ? (
          <div
            id={boardId}
            ref={boardRef}
            data-testid="home-dashboard-board"
            {...stylex.props(styles.board)}
          >
            {shown === 'now' ? (
              <NowBoard
                model={now}
                agentIcon={agentIcon}
                nowMs={nowMs}
                maxRows={forced ? undefined : maxRows}
                column={nowColumn}
                onOpenSession={onOpenSession}
                animate={animateNow}
                {...usage}
              />
            ) : (
              <WeekBento
                model={week}
                agentLabel={agentLabel}
                agentIcon={agentIcon}
                animate={animateWeek}
              />
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
