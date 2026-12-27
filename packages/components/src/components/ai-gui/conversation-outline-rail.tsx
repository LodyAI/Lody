import { text } from '@lody/ui/tokens/scales.stylex';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type FocusEvent as ReactFocusEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { usePostHog } from '@/lib/posthog-context';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { cn } from '@lody/views/lib/cn';
import { Popover } from '@/ui/armed-overlays';
import type { ConversationOutlineEntry } from '@/lib/conversation-outline';
import { useLatestRef } from '@/hooks/use-latest-ref';
import { capturePostHogSampled } from '@/lib/posthog-analytics';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import {
  NO_SCROLL_EDGE_OVERFLOW,
  buildScrollEdgeFadeMask,
  readScrollEdgeOverflow,
  scrollEdgeOverflowEquals,
} from '@/lib/scroll-edge-fade';
import {
  ACTIVE_BAR_OVERHANG,
  ACTIVE_TICK_WIDTH,
  RAIL_EDGE_FADE_LENGTH,
  RAIL_MAX_HEIGHT_RATIO,
  RAIL_SCROLL_PADDING,
  RAIL_TRACK_INSET,
  RAIL_TRACK_WIDTH,
  RAIL_WIDTH,
  TICK_PITCH,
  outlineTickRestingWidth,
  outlineTickWidthAt,
  tickLineTopOffset,
} from './conversation-outline-rail-geometry';
import {
  ArrivalIntentDetector,
  EMPTY_ARRIVAL_INTENT_EVALUATION,
  type ArrivalIntentEvaluation,
  type ArrivalIntentRect,
} from './conversation-outline-arrival-intent';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeDuration,
  themeEasing,
  themeFontWeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';

/**
 * A fixed left rail of one tick per conversation round, so a reader can see
 * where they are in a long session and jump between turns. Hovering a tick
 * shows that round's opening words and the agent's opening reply, and magnifies
 * the rail around the cursor — the pointer's own tick extends furthest and its
 * neighbours taper off along a normal distribution, so the tick under the
 * cursor is unmistakable while the rail still reads as one continuous shape.
 *
 * **Where this mounts matters.** It is an absolutely-positioned overlay of the
 * whole conversation page, never a row inside the Virtua list — a row would
 * scroll away. The page-level mount also keeps its centre stable when the
 * composer changes height.
 *
 * **Two rendering rules keep it off the scroll hot path.** The conversation is
 * already a fragile render surface (see this folder's AGENTS.md), so:
 *
 *  1. Reader position never enters the tick list's props, or every tick would
 *     re-render on every scroll event. The active round is painted by a single
 *     absolutely-positioned bar whose `translateY` is pure arithmetic over a
 *     fixed pitch — no measurement, no per-tick state — and `aria-current` is
 *     synced imperatively; see {@link useActiveTickSync}.
 *  2. Magnification DOES flow through props, because it changes every tick at
 *     once. That is affordable where reader position is not: it is driven by
 *     pointer entry (a handful of events as the cursor crosses ticks), not by
 *     scrolling at frame rate. Each tick is memoized on its own width, so a
 *     pointer move only re-renders the few ticks inside the bell.
 */

/**
 * The rail uses a short hover-intent warmup so brushing across ticks does not
 * flash cards, while the Popover's own presence animation supplies the visual
 * transition once the pointer settles.
 */
const HOVER_WARMUP_MS = 200;
const HOVER_WARM_WINDOW_MS = 2_500;

export interface ConversationOutlineRailProps {
  entries: readonly ConversationOutlineEntry[];
  /** Index into `entries`, or -1 when the reader position is unknown. */
  activeIndex: number;
  /** Jump to the round at this index into `entries`. */
  onJumpToRound: (index: number) => void;
  /**
   * The full-page overlay that owns the rail's coordinate system. Omit this
   * for standalone uses such as the component story, where the local pane is
   * the intended coordinate system.
   */
  overlayRoot?: HTMLElement | null;
  /**
   * Opt into the conservative arrival predictor. Removing this prop restores
   * the fixed hover warmup with no listener or detector left running.
   */
  enableArrivalIntent?: boolean;
  /** Storybook/dev instrumentation only. The rail never persists or uploads it. */
  onArrivalIntentDebugEvent?: (event: ConversationOutlineArrivalIntentDebugEvent) => void;
  /**
   * The pointer reached this round's tick. The stream uses it to hydrate a
   * round whose preview is still empty so the card can fill in.
   */
  onPreviewRound?: (index: number) => void;
  className?: string;
}

export type ConversationOutlineHoverOpenSource = 'arrival-intent' | 'warm' | 'delay';

export type ConversationOutlineArrivalIntentDebugEvent =
  | {
      type: 'sample';
      at: number;
      point: { xFromTarget: number; yFromTarget: number };
      target: { width: number; height: number };
      evaluation: ArrivalIntentEvaluation;
      predictionActive: boolean;
      predictionActivated: boolean;
      predictedUntil: number | null;
    }
  | {
      type: 'tick-enter';
      at: number;
      index: number;
      source: ConversationOutlineHoverOpenSource;
      evaluation: ArrivalIntentEvaluation;
    }
  | {
      type: 'card-open';
      at: number;
      index: number;
      source: ConversationOutlineHoverOpenSource;
    }
  | {
      type: 'rail-leave';
      at: number;
      cardWasOpen: boolean;
      evaluation: ArrivalIntentEvaluation;
    }
  | { type: 'round-jump'; at: number; index: number };

const OUTLINE_INDEX_ATTRIBUTE = 'data-outline-index';

const styles = stylex.create({
  tickListItem: { display: 'contents' },
  tickButton: {
    '--outline-tick-ink': {
      default: null,
      '@media (hover: hover)': {
        default: null,
        ':hover:not(:focus-visible)':
          'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 80%, transparent)',
      },
      ':focus-visible': 'color-mix(in oklab, hsl(var(--foreground) / 1) 80%, transparent)',
    },
    display: 'flex',
    width: '100%',
    alignItems: 'center',
  },
  tickLine: {
    height: '2px',
    borderRadius: themeRadius.full,
    backgroundColor: 'var(--outline-tick-ink)',
    transitionProperty: 'background-color,width',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing.out,
  },
  rail: {
    '--outline-tick-ink': {
      default: 'hsl(var(--muted-foreground) / 0.32)',
      '@media (hover: hover)': {
        default: null,
        ':hover': 'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 50%, transparent)',
      },
    },
    pointerEvents: 'none',
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    zIndex: 10,
    display: { default: 'none', '@container (min-width: 928px)': 'flex' },
    alignItems: 'center',
  },
  strip: {
    pointerEvents: 'auto',
    overflowY: 'auto',
    scrollbarWidth: 'none',
    '::-webkit-scrollbar': { display: 'none' },
  },
  track: { position: 'relative' },
  list: {
    margin: 0,
    display: 'flex',
    listStyleType: 'none',
    flexDirection: 'column',
    padding: 0,
  },
  activeBar: {
    pointerEvents: 'none',
    position: 'absolute',
    left: 0,
    top: 0,
    height: '2px',
    borderRadius: themeRadius.full,
    backgroundColor: 'hsl(var(--foreground) / 0.8)',
    transitionProperty: 'transform,width',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing.out,
  },
  card: {
    padding: 'calc(var(--spacing) * 3)',
    pointerEvents: 'none',
    width: '18rem',
    userSelect: 'none',
  },
  cardTitle: {
    overflow: 'hidden',
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 3,
    fontSize: text.subheadlineSize,
    fontWeight: themeFontWeight.medium,
    lineHeight: '1.375',
    color: themeColors.foreground,
  },
  cardPreview: {
    marginTop: themeSpace[1.5],
    overflow: 'hidden',
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 6,
    fontSize: text.footnoteSize,
    lineHeight: '1.625',
    color: themeColors.mutedForeground,
  },
});

/** All rail interaction is delegated from the list, so events resolve here. */
const readTickElement = (target: EventTarget | null): HTMLElement | null => {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>(`[${OUTLINE_INDEX_ATTRIBUTE}]`);
};

const readTickIndexOf = (tick: HTMLElement | null): number => {
  if (!tick) return -1;
  const parsed = Number(tick.getAttribute(OUTLINE_INDEX_ATTRIBUTE));
  return Number.isInteger(parsed) ? parsed : -1;
};

const readTickIndex = (target: EventTarget | null): number =>
  readTickIndexOf(readTickElement(target));

/**
 * Point `aria-current` at the round the reader is in, without re-rendering the
 * tick list. React owns every other attribute on these buttons, so this has to
 * re-run after any commit that re-creates them — hence the dependency on the
 * tick list's own inputs, not just on `activeIndex`.
 */
const OUTLINE_WINDOW_THRESHOLD = 120;
const OUTLINE_WINDOW_OVERSCAN = 24;
const OUTLINE_DEFAULT_VIEWPORT_TICKS = 48;

function resolveOutlineWindow(
  tickCount: number,
  scrollTop: number,
  clientHeight: number,
  anchorIndex: number
): { start: number; end: number } {
  if (tickCount <= OUTLINE_WINDOW_THRESHOLD) {
    return { start: 0, end: tickCount };
  }
  if (clientHeight <= 0) {
    const center = anchorIndex >= 0 ? anchorIndex : tickCount - 1;
    const half = Math.ceil(OUTLINE_DEFAULT_VIEWPORT_TICKS / 2) + OUTLINE_WINDOW_OVERSCAN;
    const start = Math.max(0, Math.min(tickCount - 1, center - half));
    const end = Math.min(tickCount, start + half * 2);
    return { start, end };
  }
  const visibleStart = Math.floor(Math.max(0, scrollTop - RAIL_SCROLL_PADDING) / TICK_PITCH);
  const visibleEnd = Math.ceil(
    Math.max(0, scrollTop - RAIL_SCROLL_PADDING + clientHeight) / TICK_PITCH
  );
  const start = Math.max(0, visibleStart - OUTLINE_WINDOW_OVERSCAN);
  const end = Math.min(tickCount, visibleEnd + OUTLINE_WINDOW_OVERSCAN);
  return { start, end };
}

function useActiveTickSync(
  containerRef: React.RefObject<HTMLOListElement | null>,
  activeIndex: number,
  /** The tick list's own input — re-run whenever a commit re-created the buttons. */
  entries: readonly ConversationOutlineEntry[],
  windowStart: number,
  windowEnd: number
): void {
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const previous = container.querySelector('[aria-current="true"]');
    if (previous) previous.removeAttribute('aria-current');
    if (activeIndex < 0) return;
    const next = container.querySelector(`[${OUTLINE_INDEX_ATTRIBUTE}="${activeIndex}"]`);
    next?.setAttribute('aria-current', 'true');
  }, [activeIndex, containerRef, entries, windowStart, windowEnd]);
}

/**
 * One tick, memoized on its resolved width. As the pointer moves by one tick,
 * only the handful inside the magnification bell change width; every other tick
 * bails out of this compare rather than re-rendering.
 */
const OutlineTick = memo(function OutlineTick({
  index,
  width,
  tabbable,
  label,
}: {
  index: number;
  width: number;
  tabbable: boolean;
  label: string;
}) {
  return (
    <li {...stylex.props(styles.tickListItem)}>
      <button
        type="button"
        {...{ [OUTLINE_INDEX_ATTRIBUTE]: index }}
        tabIndex={tabbable ? 0 : -1}
        aria-label={label}
        // The hit area spans the whole track and one full pitch of height; only
        // the inner line is visible. Focus shows on the line (via the group),
        // never as a ring around the invisible hit box.
        className={cn('group/tick', stylex.props(styles.tickButton).className)}
        style={{ height: TICK_PITCH }}
      >
        <span aria-hidden="true" style={{ width }} {...stylex.props(styles.tickLine)} />
      </button>
    </li>
  );
});

const OutlineTickList = memo(function OutlineTickList({
  entries,
  windowStart,
  windowEnd,
  tabbableIndex,
  magnifiedIndex,
  jumpLabel,
}: {
  entries: readonly ConversationOutlineEntry[];
  windowStart: number;
  windowEnd: number;
  tabbableIndex: number;
  /** Tick under the pointer, or -1 when the pointer is off the rail. */
  magnifiedIndex: number;
  jumpLabel: (entry: ConversationOutlineEntry) => string;
}) {
  const start = Math.max(0, Math.min(windowStart, entries.length));
  const end = Math.max(start, Math.min(windowEnd, entries.length));
  const rendered: React.ReactNode[] = [];
  for (let index = start; index < end; index += 1) {
    const entry = entries[index]!;
    rendered.push(
      <OutlineTick
        key={entry.key}
        index={index}
        width={outlineTickWidthAt(outlineTickRestingWidth(entry.weight), index, magnifiedIndex)}
        tabbable={index === tabbableIndex}
        label={jumpLabel(entry)}
      />
    );
  }
  return <>{rendered}</>;
});

export function ConversationOutlineRail({
  entries,
  activeIndex,
  onJumpToRound,
  overlayRoot = null,
  enableArrivalIntent = false,
  onArrivalIntentDebugEvent,
  onPreviewRound,
  className,
}: ConversationOutlineRailProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLOListElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [tabbableIndex, setTabbableIndex] = useState(0);
  /**
   * Tick under the pointer RIGHT NOW. Drives magnification, so it updates the
   * moment the cursor crosses into a tick — unlike {@link hoverCard}, which
   * waits out the warmup so brushing past the rail does not flash a card.
   */
  const [pointerIndex, setPointerIndex] = useState(-1);
  /** One state, because the index and its anchor are never meaningful apart. */
  const [hoverCard, setHoverCard] = useState<{ index: number; element: HTMLElement } | null>(null);
  /** Separate visibility from content so the close animation never fades an empty card. */
  const [cardOpen, setCardOpen] = useState(false);

  const activeIndexRef = useLatestRef(activeIndex);
  const arrivalIntentDebugRef = useLatestRef(onArrivalIntentDebugEvent);
  const onPreviewRoundRef = useLatestRef(onPreviewRound);
  const arrivalIntentDetectorRef = useRef<ArrivalIntentDetector | null>(null);
  const tickCount = entries.length;
  const postHog = usePostHog();

  const untitledRound = t('sessions.outline.untitledRound', 'Untitled turn');
  const jumpLabel = useCallback(
    (entry: ConversationOutlineEntry) => entry.title || untitledRound,
    [untitledRound]
  );

  const [tickWindow, setTickWindow] = useState(() =>
    resolveOutlineWindow(tickCount, 0, 0, activeIndex)
  );
  const pendingFocusIndexRef = useRef<number | null>(null);
  const effectiveWindow =
    tickCount <= OUTLINE_WINDOW_THRESHOLD
      ? { start: 0, end: tickCount }
      : {
          start: Math.max(0, Math.min(tickWindow.start, tickCount)),
          end: Math.max(0, Math.min(tickWindow.end, tickCount)),
        };

  useActiveTickSync(listRef, activeIndex, entries, effectiveWindow.start, effectiveWindow.end);

  useEffect(() => {
    if (!enableArrivalIntent) {
      arrivalIntentDetectorRef.current = null;
      return undefined;
    }

    const target = scrollRef.current;
    const ownerDocument = target?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (!target || !ownerDocument || !ownerWindow) return undefined;

    const detector = new ArrivalIntentDetector();
    arrivalIntentDetectorRef.current = detector;
    let bounds: ArrivalIntentRect = target.getBoundingClientRect();
    let boundsReadAt = ownerWindow.performance.now();

    const refreshBounds = () => {
      bounds = target.getBoundingClientRect();
      boundsReadAt = ownerWindow.performance.now();
    };
    const stopObservingResize = observeResizeOnAnimationFrame(target, refreshBounds);

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || event.buttons !== 0) {
        detector.reset();
        return;
      }

      const now = ownerWindow.performance.now();
      // Split panes can move the rail without resizing it. Refresh occasionally,
      // while ResizeObserver handles ordinary pane and viewport changes promptly.
      if (now - boundsReadAt > 250) refreshBounds();
      const update = detector.push({ x: event.clientX, y: event.clientY, time: now }, bounds);
      arrivalIntentDebugRef.current?.({
        type: 'sample',
        at: now,
        point: {
          xFromTarget: event.clientX - bounds.left,
          yFromTarget: event.clientY - bounds.top,
        },
        target: { width: bounds.right - bounds.left, height: bounds.bottom - bounds.top },
        evaluation: update.evaluation,
        predictionActive: update.predictionActive,
        predictionActivated: update.predictionActivated,
        predictedUntil: update.predictedUntil,
      });
    };
    const reset = () => detector.reset();

    ownerDocument.addEventListener('pointermove', handlePointerMove, { passive: true });
    ownerWindow.addEventListener('resize', refreshBounds, { passive: true });
    ownerWindow.addEventListener('blur', reset);

    return () => {
      stopObservingResize();
      ownerDocument.removeEventListener('pointermove', handlePointerMove);
      ownerWindow.removeEventListener('resize', refreshBounds);
      ownerWindow.removeEventListener('blur', reset);
      if (arrivalIntentDetectorRef.current === detector) {
        arrivalIntentDetectorRef.current = null;
      }
    };
  }, [arrivalIntentDebugRef, enableArrivalIntent, overlayRoot, tickCount]);

  // Keep the active tick inside the strip when the rail itself has to scroll.
  // Computed from the fixed pitch rather than `scrollIntoView` so the
  // conversation's scroll handler never triggers a forced layout here.
  useEffect(() => {
    const strip = scrollRef.current;
    if (!strip || activeIndex < 0) return;
    const viewport = strip.clientHeight;
    if (strip.scrollHeight <= viewport) return;
    const lineTop = RAIL_SCROLL_PADDING + tickLineTopOffset(activeIndex);
    const target = lineTop - viewport / 2;
    const clamped = Math.max(0, Math.min(target, strip.scrollHeight - viewport));
    if (Math.abs(strip.scrollTop - clamped) > 1) {
      strip.scrollTop = clamped;
    }
  }, [activeIndex]);

  // Which edges have ticks beyond them, so the strip can fade there. Assigning
  // `scrollTop` above fires a scroll event, so the handler below covers the
  // auto-centring too; this effect only has to catch mount and content changes.
  const [edgeOverflow, setEdgeOverflow] = useState(NO_SCROLL_EDGE_OVERFLOW);
  const syncEdgeFade = useCallback(() => {
    const strip = scrollRef.current;
    if (!strip) return;
    const next = readScrollEdgeOverflow(strip);
    setEdgeOverflow((current) => (scrollEdgeOverflowEquals(current, next) ? current : next));
    const nextWindow = resolveOutlineWindow(
      tickCount,
      strip.scrollTop,
      strip.clientHeight,
      activeIndexRef.current
    );
    setTickWindow((current) =>
      current.start === nextWindow.start && current.end === nextWindow.end ? current : nextWindow
    );
  }, [activeIndexRef, tickCount]);

  // Only the tick COUNT can change which edges overflow, and `entries` takes a
  // new identity for every delta that grows a preview — so keying this on the
  // array would tear down the observer and re-measure at token rate.
  useEffect(() => {
    syncEdgeFade();
    const strip = scrollRef.current;
    if (!strip) return undefined;
    // The pane resizing changes what fits, and therefore which edges overflow.
    return observeResizeOnAnimationFrame(strip, syncEdgeFade);
  }, [syncEdgeFade, tickCount]);

  const cardOpenRef = useLatestRef(cardOpen);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastClosedAtRef = useRef(0);
  const warmBrowsingRef = useRef(false);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current === null) return;
    clearTimeout(openTimerRef.current);
    openTimerRef.current = null;
  }, []);

  useEffect(() => clearOpenTimer, [clearOpenTimer]);

  const handlePointerOver = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      // Touch has no hover; a tap should jump, not open a card it cannot dismiss.
      if (event.pointerType === 'touch') return;
      const element = readTickElement(event.target);
      const index = readTickIndexOf(element);
      if (!element || index === -1) return;
      if (readTickElement(event.relatedTarget) === element) return;

      // Magnify immediately — this is direct manipulation and must not wait on
      // the card's warmup, or the rail would feel unresponsive to the cursor.
      setPointerIndex(index);
      clearOpenTimer();
      const now = performance.now();
      const isWarm =
        warmBrowsingRef.current &&
        (cardOpenRef.current || Date.now() - lastClosedAtRef.current < HOVER_WARM_WINDOW_MS);
      if (!isWarm) warmBrowsingRef.current = false;
      const bypassWarmup =
        !isWarm &&
        event.pointerType === 'mouse' &&
        (arrivalIntentDetectorRef.current?.consumePrediction(now) ?? false);
      const source: ConversationOutlineHoverOpenSource = isWarm
        ? 'warm'
        : bypassWarmup
          ? 'arrival-intent'
          : 'delay';
      arrivalIntentDebugRef.current?.({
        type: 'tick-enter',
        at: now,
        index,
        source,
        evaluation:
          arrivalIntentDetectorRef.current?.getEvaluation() ?? EMPTY_ARRIVAL_INTENT_EVALUATION,
      });
      if (isWarm || bypassWarmup) {
        if (bypassWarmup) warmBrowsingRef.current = false;
        onPreviewRoundRef.current?.(index);
        setHoverCard({ index, element });
        setCardOpen(true);
        arrivalIntentDebugRef.current?.({ type: 'card-open', at: now, index, source });
        return;
      }
      openTimerRef.current = setTimeout(() => {
        openTimerRef.current = null;
        // Deliberately waiting out the fixed delay is what earns the old
        // rapid-browsing window. A predictor bypass never arms it.
        warmBrowsingRef.current = true;
        onPreviewRoundRef.current?.(index);
        setHoverCard({ index, element });
        setCardOpen(true);
        arrivalIntentDebugRef.current?.({
          type: 'card-open',
          at: performance.now(),
          index,
          source: 'delay',
        });
      }, HOVER_WARMUP_MS);
    },
    [arrivalIntentDebugRef, cardOpenRef, clearOpenTimer, onPreviewRoundRef]
  );

  const handlePointerLeave = useCallback(() => {
    // The swell collapses with the cursor. The card content stays in state until
    // Radix finishes its own close animation, so the animation never fades an
    // empty surface.
    setPointerIndex(-1);
    clearOpenTimer();
    arrivalIntentDebugRef.current?.({
      type: 'rail-leave',
      at: performance.now(),
      cardWasOpen: cardOpenRef.current,
      evaluation:
        arrivalIntentDetectorRef.current?.getEvaluation() ?? EMPTY_ARRIVAL_INTENT_EVALUATION,
    });
    if (cardOpenRef.current && warmBrowsingRef.current) {
      lastClosedAtRef.current = Date.now();
    }
    setCardOpen(false);
  }, [arrivalIntentDebugRef, cardOpenRef, clearOpenTimer]);

  // Depends on the COUNT, not the array: the outline gets a new identity per
  // streamed delta, and this callback feeds the list's click/key handlers.
  const jumpTo = useCallback(
    (index: number) => {
      if (index < 0 || index >= tickCount) return;
      setTabbableIndex(index);
      onJumpToRound(index);
    },
    [onJumpToRound, tickCount]
  );

  const handleClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      const index = readTickIndex(event.target);
      if (index === -1) return;
      clearOpenTimer();
      const fromHoverPreview = cardOpenRef.current;
      if (cardOpenRef.current && warmBrowsingRef.current) {
        lastClosedAtRef.current = Date.now();
      }
      setCardOpen(false);
      capturePostHogSampled(
        postHog,
        'outline/jumped',
        { from_hover_preview: fromHoverPreview, entry_count: tickCount },
        { tier: 'C' }
      );
      arrivalIntentDebugRef.current?.({
        type: 'round-jump',
        at: performance.now(),
        index,
      });
      jumpTo(index);
    },
    [arrivalIntentDebugRef, cardOpenRef, clearOpenTimer, jumpTo, postHog, tickCount]
  );

  const focusTick = useCallback(
    (index: number) => {
      const container = listRef.current;
      if (!container) return;
      const tick = container.querySelector<HTMLElement>(`[${OUTLINE_INDEX_ATTRIBUTE}="${index}"]`);
      if (tick) {
        pendingFocusIndexRef.current = null;
        tick.focus();
        return;
      }
      // Target tick lies outside the currently windowed slice: scroll the strip
      // to bring it into the window and focus it once React commits the slice.
      pendingFocusIndexRef.current = index;
      const strip = scrollRef.current;
      if (strip) {
        const viewport = strip.clientHeight;
        const lineTop = RAIL_SCROLL_PADDING + tickLineTopOffset(index);
        const target = Math.max(0, Math.min(lineTop - viewport / 2, strip.scrollHeight - viewport));
        strip.scrollTop = target;
      }
      setTickWindow(
        resolveOutlineWindow(
          tickCount,
          scrollRef.current?.scrollTop ?? 0,
          scrollRef.current?.clientHeight ?? 0,
          index
        )
      );
    },
    [tickCount]
  );

  useLayoutEffect(() => {
    const targetIndex = pendingFocusIndexRef.current;
    if (targetIndex === null) return;
    const tick = listRef.current?.querySelector<HTMLElement>(
      `[${OUTLINE_INDEX_ATTRIBUTE}="${targetIndex}"]`
    );
    if (!tick) return;
    pendingFocusIndexRef.current = null;
    tick.focus();
  }, [effectiveWindow.start, effectiveWindow.end]);

  /**
   * Tab lands on the round the reader is actually in rather than always on the
   * first one. Reads the active index from a ref so this costs no subscription.
   */
  const handleFocus = useCallback(
    (event: ReactFocusEvent<HTMLElement>) => {
      const index = readTickIndex(event.target);
      if (index === -1) return;
      const active = activeIndexRef.current;
      if (index === 0 && active > 0 && !event.currentTarget.contains(event.relatedTarget)) {
        setTabbableIndex(active);
        focusTick(active);
        return;
      }
      setTabbableIndex(index);
    },
    [activeIndexRef, focusTick]
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      const index = readTickIndex(event.target);
      if (index === -1) return;

      let nextIndex = -1;
      if (event.key === 'ArrowDown') nextIndex = Math.min(index + 1, tickCount - 1);
      else if (event.key === 'ArrowUp') nextIndex = Math.max(index - 1, 0);
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = tickCount - 1;

      if (nextIndex !== -1) {
        event.preventDefault();
        setTabbableIndex(nextIndex);
        focusTick(nextIndex);
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        jumpTo(index);
      }
    },
    [focusTick, jumpTo, tickCount]
  );

  const hoveredEntry = hoverCard ? (entries[hoverCard.index] ?? null) : null;
  const contentHeight = tickCount * TICK_PITCH;
  const edgeMask = buildScrollEdgeFadeMask(edgeOverflow, RAIL_EDGE_FADE_LENGTH);
  const activeBarTop = activeIndex < 0 ? 0 : tickLineTopOffset(activeIndex);
  // The active bar rides the same bell as the ticks, so magnifying the round
  // the reader is in extends the bright bar too instead of leaving a dim tick
  // growing out from under a fixed-width highlight. `max` keeps its resting
  // presence: a light round's tick is short, but its bar still reads as the
  // widest thing on the rail when nothing is magnified.
  const activeEntry = activeIndex < 0 ? undefined : entries[activeIndex];
  const activeBarWidth =
    activeEntry === undefined
      ? ACTIVE_TICK_WIDTH
      : Math.max(
          ACTIVE_TICK_WIDTH,
          outlineTickWidthAt(
            outlineTickRestingWidth(activeEntry.weight),
            activeIndex,
            pointerIndex
          ) + ACTIVE_BAR_OVERHANG
        );

  if (tickCount < 2) return null;

  const rail = (
    <nav
      aria-label={t('sessions.outline.railLabel', 'Conversation outline')}
      // Low contrast at rest so the rail reads as a margin marker, not chrome;
      // the whole strip lifts together on hover so a single tick never has to
      // be found before it becomes visible.
      className={cn('group/rail', stylex.props(styles.rail).className, className)}
      style={{ width: RAIL_WIDTH }}
    >
      <div
        ref={scrollRef}
        onScroll={syncEdgeFade}
        {...stylex.props(styles.strip)}
        style={{
          // Capped rather than full-height: a long session otherwise runs the
          // ticks edge to edge and the rail reads as page chrome instead of a
          // margin marker. Past the cap the strip scrolls and keeps the active
          // round centred.
          maxHeight: `${RAIL_MAX_HEIGHT_RATIO * 100}%`,
          paddingBlock: RAIL_SCROLL_PADDING,
          paddingLeft: RAIL_TRACK_INSET,
          // Fades only the edge that actually has ticks past it, so the rail
          // stops on a hard crop exactly when there is nothing more to reach.
          maskImage: edgeMask,
          WebkitMaskImage: edgeMask,
        }}
      >
        {/* The track is wide enough for a fully magnified tick. It has to be:
            `overflow-y: auto` makes the x axis `auto` too, so a tick wider than
            this would scroll the rail sideways instead of just extending.
            The list also stays IN FLOW — an absolutely-positioned list would
            leave this box with nothing to size from, collapsing every tick to
            zero width. Only the active bar is taken out of flow. */}
        <div
          {...stylex.props(styles.track)}
          style={{ width: RAIL_TRACK_WIDTH, height: contentHeight }}
        >
          <ol
            ref={listRef}
            {...stylex.props(styles.list)}
            style={
              tickCount > OUTLINE_WINDOW_THRESHOLD
                ? {
                    paddingTop: effectiveWindow.start * TICK_PITCH,
                    paddingBottom: (tickCount - effectiveWindow.end) * TICK_PITCH,
                  }
                : undefined
            }
            onPointerOver={handlePointerOver}
            onPointerLeave={handlePointerLeave}
            onClick={handleClick}
            onFocus={handleFocus}
            onKeyDown={handleKeyDown}
          >
            <OutlineTickList
              entries={entries}
              windowStart={effectiveWindow.start}
              windowEnd={effectiveWindow.end}
              tabbableIndex={
                tabbableIndex >= effectiveWindow.start && tabbableIndex < effectiveWindow.end
                  ? tabbableIndex
                  : activeIndex >= effectiveWindow.start && activeIndex < effectiveWindow.end
                    ? activeIndex
                    : effectiveWindow.start
              }
              magnifiedIndex={pointerIndex}
              jumpLabel={jumpLabel}
            />
          </ol>
          {activeIndex < 0 ? null : (
            <span
              aria-hidden="true"
              {...stylex.props(styles.activeBar)}
              style={{
                width: activeBarWidth,
                transform: `translateY(${activeBarTop}px)`,
              }}
            />
          )}
        </div>
      </div>

      {/* ONE popover for the whole rail, re-anchored to the hovered tick. A
          popover per tick would mount hundreds of Radix instances for a long
          session. */}
      <Popover.Root open={cardOpen && hoveredEntry !== null}>
        <Popover.Content
          anchor={hoverCard ? { current: hoverCard.element } : undefined}
          side="right"
          align="center"
          sideOffset={10}
          // Purely informational: it must never take focus from the rail, and
          // dismissing it is the pointer's job.
          initialFocus={false}
          finalFocus={false}
          xstyle={styles.card}
          onTransitionEnd={(event) => {
            // The surface transitions out before Base UI unmounts it; clear the
            // anchor's state only once that fade has ended.
            if (
              event.target instanceof HTMLElement &&
              'endingStyle' in event.target.dataset &&
              !cardOpenRef.current
            ) {
              setHoverCard(null);
            }
          }}
        >
          {hoveredEntry === null ? null : (
            <>
              <div {...stylex.props(styles.cardTitle)}>{jumpLabel(hoveredEntry)}</div>
              <div {...stylex.props(styles.cardPreview)}>
                {hoveredEntry.preview ||
                  (hoveredEntry.startsWithAgent
                    ? t('sessions.outline.noUserMessage', 'Started by the agent.')
                    : t('sessions.outline.noReplyYet', 'No reply yet.'))}
              </div>
            </>
          )}
        </Popover.Content>
      </Popover.Root>
    </nav>
  );

  return overlayRoot === null ? rail : createPortal(rail, overlayRoot);
}

export default ConversationOutlineRail;
