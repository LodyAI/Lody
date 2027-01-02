import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  animate,
  motion,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useTransform,
  type MotionValue,
} from 'framer-motion';
import { Check, ChevronDown, X } from 'lucide-react';
import type { WorkspaceMemberSummary } from '@lody/plugin-sdk/client';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Menu } from '@lody/ui/menu';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type {
  TriageActionPreset,
  TriageCard,
  TriageSettings,
} from '@lody/shared/plugins/feedback-triage';
import { TriageCardFace } from './card-parts';
import type { FeedbackTriageCopy } from './copy';
import { pullRequestOfCard, type TriagePullRequest } from './pull-request';
import {
  Burst,
  COMMIT_PX,
  Flight,
  FLIGHT_MS,
  tiltOf,
  Verdict,
  Wash,
  type BurstSpec,
  type Exit,
  type FlightSpec,
} from './triage-flight';

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';
const WIDE_STAGE = '@container triage-stage (min-width: 640px)';
const SETTLE = 'cubic-bezier(0.22, 1, 0.36, 1)';

const LOCK_PX = 8;
/** How far ahead a release is projected: a flick counts for where it was going. */
const FLICK_AHEAD_MS = 180;
const FLICK_MIN_PX = 30;
const VISIBLE_WAITING = 2;
/** Waiting cards are only paper edges: this much shows under the card in front. */
const EDGE_PX = 7;
const EDGE_SCALE = 0.022;

const SNAP_BACK = { type: 'spring', stiffness: 420, damping: 24, mass: 0.9 } as const;
const STEP_UP = { type: 'spring', stiffness: 380, damping: 17, mass: 0.8 } as const;
const POP = { type: 'spring', stiffness: 500, damping: 13, mass: 0.7 } as const;

const deal = stylex.keyframes({
  from: { opacity: 0, translate: '0 28px' },
  to: { opacity: 1, translate: '0 0' },
});
const fanOut = stylex.keyframes({ from: { opacity: 0, transform: 'none' } });
const emptySettle = stylex.keyframes({ from: { opacity: 0, translate: '0 8px' } });

const styles = stylex.create({
  root: { position: 'relative', height: '100%', width: '100%', overflow: 'clip' },
  // Leaving cards and sparks cross the whole stage without giving it anything to scroll.
  sky: { position: 'absolute', inset: 0, zIndex: 30, pointerEvents: 'none', overflow: 'clip' },
  light: {
    position: 'absolute',
    insetBlock: 0,
    width: '45%',
    pointerEvents: 'none',
  },
  lightLeft: {
    left: 0,
    backgroundImage: `radial-gradient(ellipse 100% 65% at 0% 50%, color-mix(in oklab, ${colors.destructive} 34%, transparent), transparent)`,
  },
  lightRight: {
    right: 0,
    backgroundImage: `radial-gradient(ellipse 100% 65% at 100% 50%, color-mix(in oklab, ${colors.success} 34%, transparent), transparent)`,
  },
  stage: {
    position: 'relative',
    boxSizing: 'border-box',
    height: '100%',
    width: '100%',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[4],
    paddingInline: space[4],
    paddingTop: space[4],
    paddingBottom: space[6],
    overflowX: 'clip',
    overflowY: 'auto',
    containerType: 'inline-size',
    containerName: 'triage-stage',
  },
  stageHeld: { overflowY: 'hidden' },
  stack: {
    position: 'relative',
    flex: '1 1 0%',
    minHeight: '340px',
    maxHeight: '760px',
    width: '100%',
    maxWidth: '760px',
    marginBottom: `${EDGE_PX * VISIBLE_WAITING}px`,
  },
  slot: {
    position: 'absolute',
    inset: 0,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    overflow: 'hidden',
    transitionProperty: { default: 'background-color, opacity', [REDUCED_MOTION]: 'none' },
    transitionDuration: '260ms',
    willChange: 'transform',
  },
  // What a waiting card says stays covered until its turn, even mid-drag.
  face: {
    height: '100%',
    opacity: 1,
    translate: '0 0',
    transitionProperty: { default: 'opacity, translate', [REDUCED_MOTION]: 'opacity' },
    transitionDuration: '360ms',
    transitionTimingFunction: SETTLE,
  },
  faceCovered: { opacity: 0, translate: '0 14px', transitionDuration: '0ms' },
  front: {
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.large,
    cursor: { default: 'grab', ':active': 'grabbing' },
    touchAction: 'pan-y',
    userSelect: 'none',
  },
  // Tinted toward ink, so the edges still read under the front card's shadow.
  waiting: {
    backgroundColor: `color-mix(in oklab, ${colors.raisedBackground}, ${colors.label} 7%)`,
    boxShadow: shadow.card,
  },
  waitingFar: {
    backgroundColor: `color-mix(in oklab, ${colors.raisedBackground}, ${colors.label} 12%)`,
    boxShadow: shadow.card,
  },
  hidden: { opacity: 0 },
  dealt: {
    animationName: { default: deal, [REDUCED_MOTION]: 'none' },
    animationDuration: '480ms',
    animationTimingFunction: SETTLE,
    animationFillMode: 'backwards',
  },
  // The two answers face each other across Skip, on the sides they are dragged to.
  choices: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)',
    alignItems: 'center',
    gap: { default: space[2], [WIDE_STAGE]: space[4] },
    width: '100%',
    maxWidth: '760px',
    flexShrink: 0,
  },
  side: { display: 'flex', alignItems: 'center', minWidth: 0 },
  sideLeft: { justifyContent: { default: 'center', [WIDE_STAGE]: 'flex-end' } },
  sideRight: { justifyContent: { default: 'center', [WIDE_STAGE]: 'flex-start' } },
  choice: {
    height: 'auto',
    minWidth: 0,
    padding: space[1],
    overflow: 'visible',
  },
  choiceBody: {
    display: 'flex',
    flexDirection: { default: 'column', [WIDE_STAGE]: 'row' },
    alignItems: 'center',
    columnGap: space[3],
    rowGap: space[1],
    minWidth: 0,
  },
  choiceBodyLeft: {
    flexDirection: { default: 'column', [WIDE_STAGE]: 'row-reverse' },
    paddingInlineStart: { default: 0, [WIDE_STAGE]: space[3] },
  },
  choiceBodyRight: { paddingInlineEnd: { default: 0, [WIDE_STAGE]: space[3] } },
  choiceLabel: {
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.calloutSize,
    lineHeight: text.calloutLeading,
    fontWeight: 600,
    color: colors.label,
  },
  disc: {
    position: 'relative',
    display: 'grid',
    placeItems: 'center',
    flexShrink: 0,
    width: '60px',
    height: '60px',
    borderRadius: radius.full,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.medium,
  },
  discLeft: { color: colors.destructive },
  discRight: { color: colors.success },
  discFill: {
    position: 'absolute',
    inset: 0,
    display: 'grid',
    placeItems: 'center',
    borderRadius: radius.full,
    color: colors.background,
  },
  fillLeft: { backgroundColor: colors.destructive },
  fillRight: { backgroundColor: colors.success },
  glyph: { width: '28px', height: '28px' },
  reply: { width: '100%', maxWidth: '440px', flexShrink: 0 },
  preset: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    width: '100%',
  },
  icon: { width: '16px', height: '16px', flexShrink: 0 },
  smallIcon: { width: '14px', height: '14px', flexShrink: 0 },
  // Empty deck outline.
  emptyRoot: {
    boxSizing: 'border-box',
    height: '100%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: space[6],
  },
  emptyDeck: { position: 'relative', width: '100%', maxWidth: '440px' },
  emptyOutline: {
    position: 'absolute',
    transformOrigin: '50% 100%',
    inset: 0,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1.5px',
    borderStyle: 'dashed',
    borderColor: `color-mix(in oklab, transparent, ${colors.label} 16%)`,
    backgroundColor: colors.background,
    animationName: { default: fanOut, [REDUCED_MOTION]: 'none' },
    animationDuration: '520ms',
    animationTimingFunction: SETTLE,
  },
  emptyOutlineBack: { transform: 'translateY(14px) scale(0.956)', opacity: 0.45 },
  emptyOutlineMiddle: { transform: 'translateY(7px) scale(0.978)', opacity: 0.7 },
  emptyContent: {
    position: 'relative',
    boxSizing: 'border-box',
    minHeight: '260px',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    padding: space[8],
    textAlign: 'center',
    animationName: { default: emptySettle, [REDUCED_MOTION]: 'none' },
    animationDuration: '520ms',
    animationTimingFunction: SETTLE,
  },
  emptyTitle: {
    margin: 0,
    fontSize: 'calc(var(--ui-font-size, 14px) * 22 / 14)',
    lineHeight: 1.3,
    fontWeight: 600,
    letterSpacing: '-0.02em',
    textWrap: 'balance',
    color: colors.label,
  },
  emptyTally: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  emptyActions: {
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: space[2],
    paddingTop: space[4],
  },
});

type Direction = 'left' | 'right';

interface Drag {
  pointerId: number;
  sourceKey: string;
  /** Pointer position that maps to the card's resting place. */
  x: number;
  y: number;
  locked: boolean;
  lastX: number;
  lastY: number;
  lastT: number;
  vx: number;
  vy: number;
}

/** Keys typed into a field, or used to move inside an open list or dialog, are not decisions. */
export function ownsArrowKeys(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"], [role="tablist"], [role="dialog"], [role="alertdialog"], [aria-expanded="true"][aria-haspopup]'
    ) !== null
  );
}

export function TriageEmptyDeck({
  copy,
  kind,
  dispatched,
  skipped,
  intakePending,
  onClearFilters,
  onIntake,
  onReviewSkipped,
}: {
  copy: FeedbackTriageCopy;
  /** Why nothing is here: the deck is done, a filter hides it, or a list has no rows. */
  kind: 'reviewed' | 'filtered' | 'list';
  dispatched: number;
  skipped: number;
  intakePending: boolean;
  onClearFilters?: () => void;
  onIntake: () => void;
  onReviewSkipped: () => void;
}) {
  const title =
    kind === 'filtered'
      ? copy.status.emptyFiltered
      : kind === 'list'
        ? copy.status.emptyList
        : copy.status.emptyDeck;

  return (
    <div {...stylex.props(styles.emptyRoot)}>
      <div {...stylex.props(styles.emptyDeck)}>
        <span aria-hidden="true" {...stylex.props(styles.emptyOutline, styles.emptyOutlineBack)} />
        <span
          aria-hidden="true"
          {...stylex.props(styles.emptyOutline, styles.emptyOutlineMiddle)}
        />
        <span aria-hidden="true" {...stylex.props(styles.emptyOutline)} />
        <div {...stylex.props(styles.emptyContent)}>
          <h2 {...stylex.props(styles.emptyTitle)}>{title}</h2>
          {kind === 'reviewed' && dispatched + skipped > 0 ? (
            <p {...stylex.props(styles.emptyTally)}>{copy.status.tally(dispatched, skipped)}</p>
          ) : null}
          {kind === 'filtered' && onClearFilters ? (
            <div {...stylex.props(styles.emptyActions)}>
              <Button variant="secondary" onClick={onClearFilters}>
                {copy.filter.clear}
              </Button>
            </div>
          ) : null}
          {kind === 'reviewed' ? (
            <div {...stylex.props(styles.emptyActions)}>
              <Button variant="primary" disabled={intakePending} onClick={onIntake}>
                {intakePending ? copy.actions.syncing : copy.actions.syncCards}
              </Button>
              {skipped > 0 ? (
                <Button variant="secondary" onClick={onReviewSkipped}>
                  {copy.actions.reviewSkipped(skipped)}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** One sheet of the stack. Its `level` springs whenever a card ahead of it leaves. */
function StackCard({
  depth,
  shown,
  x,
  y,
  grip,
  progress,
  leaving,
  children,
  ...handlers
}: {
  depth: number;
  shown: boolean;
  x: MotionValue<number>;
  y: MotionValue<number>;
  grip: MotionValue<number>;
  progress: MotionValue<number>;
  /** How far the last card had been dragged when it left: the rest had risen as much. */
  leaving: RefObject<number>;
  children: ReactNode;
} & Pick<
  ComponentProps<typeof motion.article>,
  'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel'
>) {
  const reduced = useReducedMotion();
  const isFront = depth === 0;
  const level = useMotionValue(depth);
  const settled = useRef(depth);
  useLayoutEffect(() => {
    if (settled.current === depth) return;
    if (depth < settled.current) level.jump(settled.current - leaving.current);
    settled.current = depth;
    if (reduced) {
      level.jump(depth);
      return;
    }
    const controls = animate(level, depth, STEP_UP);
    return () => controls.stop();
  }, [depth, leaving, level, reduced]);

  const lift = () => level.get() - (isFront ? 0 : progress.get());
  const cardX = useTransform(() => (isFront ? x.get() : 0));
  const cardY = useTransform(() => lift() * EDGE_PX + (isFront ? y.get() : 0));
  const scale = useTransform(() => 1 - lift() * EDGE_SCALE);
  const rotate = useTransform(() => (isFront && !reduced ? tiltOf(x.get(), grip.get()) : 0));

  return (
    <motion.article
      data-testid={isFront ? 'triage-active-card' : undefined}
      inert={!isFront}
      {...(isFront ? handlers : {})}
      {...stylex.props(
        styles.slot,
        shown && styles.dealt,
        isFront ? styles.front : depth === 1 ? styles.waiting : styles.waitingFar,
        !shown && styles.hidden
      )}
      style={{
        x: cardX,
        y: cardY,
        scale,
        rotate,
        zIndex: 10 - depth,
        transformOrigin: '50% 100%',
        animationDelay: `${(VISIBLE_WAITING - depth) * 70}ms`,
      }}
    >
      {children}
    </motion.article>
  );
}

/** The round mark of an answer. It fills as the card is pulled its way. */
function Disc({
  side,
  heat,
  pop,
  discRef,
}: {
  side: Direction;
  heat: MotionValue<number>;
  pop: MotionValue<number>;
  discRef: RefObject<HTMLSpanElement | null>;
}) {
  const scale = useTransform(() => pop.get() + heat.get() * 0.2);
  const Glyph = side === 'left' ? X : Check;
  return (
    <motion.span
      ref={discRef}
      aria-hidden="true"
      {...stylex.props(styles.disc, side === 'left' ? styles.discLeft : styles.discRight)}
      style={{ scale }}
    >
      <Glyph strokeWidth={2.75} {...stylex.props(styles.glyph)} />
      <motion.span
        {...stylex.props(styles.discFill, side === 'left' ? styles.fillLeft : styles.fillRight)}
        style={{ opacity: heat }}
      >
        <Glyph strokeWidth={2.75} {...stylex.props(styles.glyph)} />
      </motion.span>
    </motion.span>
  );
}

export function TriageDeck({
  cards,
  settings,
  copy,
  members,
  replyText,
  emptyState,
  onReplyTextChange,
  onDecide,
  onReply,
  onSkip,
  onClosePr,
  onAssign,
  onOpenSession,
}: {
  cards: readonly TriageCard[];
  settings: TriageSettings;
  copy: FeedbackTriageCopy;
  members: readonly WorkspaceMemberSummary[];
  replyText: string;
  emptyState: {
    dispatched: number;
    skipped: number;
    intakePending: boolean;
    onIntake: () => void;
    onReviewSkipped: () => void;
  };
  onReplyTextChange: (next: string) => void;
  onDecide: (card: TriageCard, direction: Direction, preset: TriageActionPreset) => void;
  onReply: (card: TriageCard, reply: string) => void;
  onSkip: (card: TriageCard) => void;
  /** Absent when this host cannot act on GitHub. */
  onClosePr?: (card: TriageCard, pr: TriagePullRequest) => void;
  onAssign: (card: TriageCard, member: WorkspaceMemberSummary | null) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const front = cards[0];
  const reduced = useReducedMotion();
  const [selectedRightId, setSelectedRightId] = useState<string | null>(null);
  const rightAction: TriageActionPreset = useMemo(() => {
    const chosen = selectedRightId
      ? settings.rightActions.find((item) => item.id === selectedRightId)
      : undefined;
    return (
      chosen ??
      settings.rightActions.find((item) => item.id === settings.defaultRightActionId) ??
      settings.rightActions[0]!
    );
  }, [selectedRightId, settings.defaultRightActionId, settings.rightActions]);

  // Dragging moves these values, not React state, so a long card never re-renders per frame.
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const grip = useMotionValue(1);
  const progress = useTransform(x, (value) => Math.min(1, Math.abs(value) / COMMIT_PX));
  const leftHeat = useTransform(x, [-COMMIT_PX, 0], [1, 0]);
  const rightHeat = useTransform(x, [0, COMMIT_PX], [0, 1]);
  const leftPop = useMotionValue(1);
  const rightPop = useMotionValue(1);
  const [held, setHeld] = useState(false);
  const [armed, setArmed] = useState<Direction | null>(null);
  const [flights, setFlights] = useState<readonly FlightSpec[]>([]);
  const [bursts, setBursts] = useState<readonly BurstSpec[]>([]);
  const dragRef = useRef<Drag | null>(null);
  const leaving = useRef(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stackRef = useRef<HTMLDivElement | null>(null);
  const leftDisc = useRef<HTMLSpanElement | null>(null);
  const rightDisc = useRef<HTMLSpanElement | null>(null);
  const replyRef = useRef<HTMLInputElement | null>(null);
  const flightId = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useMotionValueEvent(x, 'change', (value) => {
    setArmed(value <= -COMMIT_PX ? 'left' : value >= COMMIT_PX ? 'right' : null);
  });

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, []);

  const returnHome = useCallback(
    (velocity = { x: 0, y: 0 }) => {
      dragRef.current = null;
      setHeld(false);
      if (reduced) {
        x.set(0);
        y.set(0);
        return;
      }
      animate(x, 0, { ...SNAP_BACK, velocity: velocity.x * 1000 });
      animate(y, 0, { ...SNAP_BACK, velocity: velocity.y * 1000 });
    },
    [reduced, x, y]
  );

  // Cancel any in-progress gesture if a background query swaps the front card.
  const frontKey = front?.sourceKey;
  useEffect(() => {
    const drag = dragRef.current;
    if (drag && drag.sourceKey !== frontKey) {
      returnHome();
    }
  }, [frontKey, returnHome]);

  const leftLabel = settings.leftAction.label;

  /**
   * The decision is recorded at once and the card that leaves is only a picture
   * of it, so the next card is live immediately and quick keys never drop one.
   */
  const sendAway = useCallback(
    (card: TriageCard, exit: Exit, label: string, velocity = { x: 0, y: 0 }) => {
      const root = rootRef.current;
      const stack = stackRef.current;
      if (root && stack) {
        const id = ++flightId.current;
        const frame = root.getBoundingClientRect();
        const box = stack.getBoundingClientRect();
        const flight: FlightSpec = {
          id,
          card,
          exit,
          label,
          box: {
            left: box.left - frame.left,
            top: box.top - frame.top,
            width: box.width,
            height: box.height,
          },
          stage: { width: frame.width, height: frame.height },
          from: { x: x.get(), y: y.get(), grip: grip.get() },
          velocity,
        };
        setFlights((prev) => [...prev, flight]);

        const disc =
          exit === 'left' ? leftDisc.current : exit === 'right' ? rightDisc.current : null;
        if (disc && !reduced) {
          const at = disc.getBoundingClientRect();
          const burst: BurstSpec = {
            id,
            side: exit === 'left' ? 'left' : 'right',
            x: at.left + at.width / 2 - frame.left,
            y: at.top + at.height / 2 - frame.top,
          };
          setBursts((prev) => [...prev, burst]);
          const pop = exit === 'left' ? leftPop : rightPop;
          pop.jump(1.35);
          animate(pop, 1, POP);
        }
        const timer = setTimeout(() => {
          timers.current.delete(timer);
          setFlights((prev) => prev.filter((item) => item.id !== id));
          setBursts((prev) => prev.filter((item) => item.id !== id));
        }, FLIGHT_MS);
        timers.current.add(timer);
      }
      leaving.current = progress.get();
      x.jump(0);
      y.jump(0);
      grip.jump(1);
      setArmed(null);
      setHeld(false);
      dragRef.current = null;
    },
    [grip, leftPop, progress, reduced, rightPop, x, y]
  );

  const decide = useCallback(
    (direction: Direction, preset?: TriageActionPreset, velocity?: { x: number; y: number }) => {
      if (!front) return;
      const action = direction === 'left' ? settings.leftAction : (preset ?? rightAction);
      sendAway(front, direction, action.label, velocity);
      onDecide(front, direction, action);
    },
    [front, onDecide, rightAction, sendAway, settings.leftAction]
  );

  const skip = useCallback(() => {
    if (!front) return;
    sendAway(front, 'skip', copy.actions.skip);
    onSkip(front);
  }, [copy.actions.skip, front, onSkip, sendAway]);

  const frontPr = useMemo(() => (front ? pullRequestOfCard(front) : null), [front]);
  const closePr = useMemo(
    () =>
      front && onClosePr && frontPr
        ? () => {
            sendAway(front, 'close', copy.actions.closePr);
            onClosePr(front, frontPr);
          }
        : undefined,
    [copy.actions.closePr, front, frontPr, onClosePr, sendAway]
  );

  useEffect(() => {
    if (!front) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (ownsArrowKeys(event.target)) return;
      if (event.key === 'ArrowLeft') decide('left');
      else if (event.key === 'ArrowRight') decide('right');
      else if (event.key.toLowerCase() === 's') skip();
      else if (event.key === '/') replyRef.current?.focus();
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [decide, front, skip]);

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!front || event.button !== 0 || !(event.target instanceof Element)) return;
    // Presses on a control, a scrollbar or selectable text belong to them.
    if (event.target.closest('button, a, input, [role^="menu"], [data-text-selectable]')) return;
    dragRef.current = {
      pointerId: event.pointerId,
      sourceKey: front.sourceKey,
      x: event.clientX,
      y: event.clientY,
      locked: false,
      lastX: event.clientX,
      lastY: event.clientY,
      lastT: event.timeStamp,
      vx: 0,
      vy: 0,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.sourceKey !== front?.sourceKey) {
      returnHome();
      return;
    }
    if (!drag.locked) {
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < LOCK_PX) return;
      if (Math.abs(dy) >= Math.abs(dx)) {
        dragRef.current = null;
        return;
      }
      drag.locked = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      // A card still springing home is caught where it is, without a jump.
      x.stop();
      y.stop();
      drag.x = event.clientX - x.get();
      drag.y = event.clientY - y.get();
      if (Math.abs(x.get()) < 1) {
        // Held low, a real card swings the other way.
        const box = event.currentTarget.getBoundingClientRect();
        grip.set(event.clientY - box.top < box.height * 0.6 ? 1 : -0.7);
      }
      setHeld(true);
    }
    const dt = event.timeStamp - drag.lastT;
    if (dt > 0) {
      drag.vx = drag.vx * 0.4 + ((event.clientX - drag.lastX) / dt) * 0.6;
      drag.vy = drag.vy * 0.4 + ((event.clientY - drag.lastY) / dt) * 0.6;
    }
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    drag.lastT = event.timeStamp;
    x.set(event.clientX - drag.x);
    y.set(event.clientY - drag.y);
  };

  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag?.locked) {
      dragRef.current = null;
      return;
    }
    if (drag.sourceKey !== front?.sourceKey) {
      returnHome();
      return;
    }
    const resting = event.timeStamp - drag.lastT > 80;
    const velocity = resting ? { x: 0, y: 0 } : { x: drag.vx, y: drag.vy };
    const dx = x.get();
    const landing = dx + velocity.x * FLICK_AHEAD_MS;
    // Pulling back before letting go takes the answer back.
    const decided =
      Math.abs(dx) > FLICK_MIN_PX &&
      Math.abs(landing) >= COMMIT_PX &&
      Math.sign(landing) === Math.sign(dx);
    if (decided) decide(dx < 0 ? 'left' : 'right', undefined, velocity);
    else returnHome(velocity);
  };

  const submitReply = (event: FormEvent) => {
    event.preventDefault();
    const reply = replyText.trim();
    if (!front || !reply) return;
    sendAway(front, 'reply', copy.actions.customReplyAction);
    onReply(front, reply);
  };

  const hasReply = replyText.trim().length > 0;
  const visibleKeys = useMemo(() => new Set(cards.map((card) => card.sourceKey)), [cards]);
  const activeFlights = useMemo(
    () => flights.filter((flight) => !visibleKeys.has(flight.card.sourceKey)),
    [flights, visibleKeys]
  );
  const faceProps = {
    copy,
    members,
    leftLabel,
    rightLabel: rightAction.label,
    onAssign,
    onOpenSession,
  };

  return (
    <div ref={rootRef} {...stylex.props(styles.root)}>
      {front ? (
        <>
          <motion.div
            aria-hidden="true"
            {...stylex.props(styles.light, styles.lightLeft)}
            style={{ opacity: leftHeat }}
          />
          <motion.div
            aria-hidden="true"
            {...stylex.props(styles.light, styles.lightRight)}
            style={{ opacity: rightHeat }}
          />
          <div {...stylex.props(styles.stage, held && styles.stageHeld)}>
            <div ref={stackRef} {...stylex.props(styles.stack)}>
              {cards.slice(0, VISIBLE_WAITING + 2).map((card, index) => (
                <StackCard
                  key={card.sourceKey}
                  // The card after the last visible one waits, unseen, where it will appear.
                  depth={Math.min(index, VISIBLE_WAITING)}
                  shown={index <= VISIBLE_WAITING}
                  x={x}
                  y={y}
                  grip={grip}
                  progress={progress}
                  leaving={leaving}
                  onPointerDown={onPointerDown}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerCancel={() => returnHome()}
                >
                  {index < 2 ? (
                    <div {...stylex.props(styles.face, index > 0 && styles.faceCovered)}>
                      <TriageCardFace
                        card={card}
                        {...faceProps}
                        onClosePr={index === 0 ? closePr : undefined}
                      />
                    </div>
                  ) : null}
                  {index === 0 ? (
                    <>
                      <Wash side="left" heat={leftHeat} />
                      <Wash side="right" heat={rightHeat} />
                      <Verdict side="left" heat={leftHeat} armed={armed === 'left'}>
                        {leftLabel}
                      </Verdict>
                      <Verdict side="right" heat={rightHeat} armed={armed === 'right'}>
                        {rightAction.label}
                      </Verdict>
                    </>
                  ) : null}
                </StackCard>
              ))}
            </div>

            <div {...stylex.props(styles.choices)}>
              <div {...stylex.props(styles.side, styles.sideLeft)}>
                <Button
                  variant="ghost"
                  shape="pill"
                  title="←"
                  data-testid="triage-left-action"
                  xstyle={styles.choice}
                  onClick={() => decide('left')}
                >
                  <span {...stylex.props(styles.choiceBody, styles.choiceBodyLeft)}>
                    <Disc side="left" heat={leftHeat} pop={leftPop} discRef={leftDisc} />
                    <span {...stylex.props(styles.choiceLabel)}>{leftLabel}</span>
                  </span>
                </Button>
              </div>
              <Button size="large" shape="pill" variant="ghost" title="S" onClick={skip}>
                {copy.actions.skip}
              </Button>
              <div {...stylex.props(styles.side, styles.sideRight)}>
                <Button
                  variant="ghost"
                  shape="pill"
                  title="→"
                  data-testid="triage-right-action"
                  xstyle={styles.choice}
                  onClick={() => decide('right')}
                >
                  <span {...stylex.props(styles.choiceBody, styles.choiceBodyRight)}>
                    <Disc side="right" heat={rightHeat} pop={rightPop} discRef={rightDisc} />
                    <span {...stylex.props(styles.choiceLabel)}>{rightAction.label}</span>
                  </span>
                </Button>
                <Menu.Root>
                  <Menu.Trigger
                    render={
                      <Button
                        icon
                        size="small"
                        variant="ghost"
                        aria-label={copy.actions.chooseRightAction}
                        data-testid="triage-right-action-menu"
                      >
                        <ChevronDown {...stylex.props(styles.icon)} />
                      </Button>
                    }
                  />
                  <Menu.Content align="end">
                    {settings.rightActions.map((preset) => (
                      <Menu.Item
                        key={preset.id}
                        onClick={() => {
                          setSelectedRightId(preset.id);
                          decide('right', preset);
                        }}
                      >
                        <span {...stylex.props(styles.preset)}>
                          {preset.label}
                          {preset.id === rightAction.id ? (
                            <Check {...stylex.props(styles.smallIcon)} />
                          ) : null}
                        </span>
                      </Menu.Item>
                    ))}
                  </Menu.Content>
                </Menu.Root>
              </div>
            </div>
            <form onSubmit={submitReply} {...stylex.props(styles.reply)}>
              <Input
                ref={replyRef}
                size="large"
                value={replyText}
                placeholder={copy.actions.customReplyPlaceholder}
                aria-label={copy.actions.customReplyAction}
                title="/"
                data-testid="triage-custom-reply-input"
                onChange={(event) => onReplyTextChange(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') event.currentTarget.blur();
                }}
                trailing={
                  hasReply ? (
                    <Button
                      type="submit"
                      size="small"
                      variant="primary"
                      data-testid="triage-custom-reply-submit"
                    >
                      {copy.actions.send}
                    </Button>
                  ) : (
                    <span />
                  )
                }
              />
            </form>
          </div>
        </>
      ) : (
        <TriageEmptyDeck copy={copy} kind="reviewed" {...emptyState} />
      )}

      <div aria-hidden="true" inert {...stylex.props(styles.sky)}>
        {activeFlights.map((flight) => (
          <Flight key={flight.id} flight={flight}>
            <TriageCardFace card={flight.card} {...faceProps} />
          </Flight>
        ))}
        {bursts.map((burst) => (
          <Burst key={burst.id} burst={burst} />
        ))}
      </div>
    </div>
  );
}
