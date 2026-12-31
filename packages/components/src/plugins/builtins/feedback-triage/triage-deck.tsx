import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type PointerEvent,
} from 'react';
import * as stylex from '@stylexjs/stylex';
import { ArrowLeft, ArrowRight, Check, ChevronDown } from 'lucide-react';
import type { WorkspaceMemberSummary } from '@lody/plugin-sdk/client';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Kbd } from '@lody/ui/kbd';
import { Menu } from '@lody/ui/menu';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type {
  TriageActionPreset,
  TriageCard,
  TriageSettings,
} from '@lody/shared/plugins/feedback-triage';
import { CARD_TAB_HEIGHT, TriageCardFace } from './card-parts';
import type { FeedbackTriageCopy } from './copy';

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';
const WIDE_STAGE = '@container triage-stage (min-width: 940px)';
const SETTLE = 'cubic-bezier(0.22, 1, 0.36, 1)';

const COMMIT_PX = 110;
const LOCK_PX = 10;
/** A quick flick decides before the card has travelled the whole way. */
const FLICK_PX_PER_MS = 0.55;
const FLICK_MIN_PX = 36;
const DEPART_MS = 340;
/** How far right each waiting card sits from the one in front of it. */
const FAN_X = 14;
const VISIBLE_WAITING = 2;
// Applied inline: StyleX cannot read a constant from another module.
const STACK_TOP = `${CARD_TAB_HEIGHT * VISIBLE_WAITING}px`;

const deal = stylex.keyframes({
  from: { opacity: 0, translate: '0 28px' },
  to: { opacity: 1, translate: '0 0' },
});

const depart = stylex.keyframes({
  from: {
    opacity: 1,
    transform:
      'translate3d(var(--triage-from-x), var(--triage-from-y), 0) rotate(var(--triage-from-r))',
  },
  '60%': { opacity: 1 },
  to: {
    opacity: 0,
    transform: 'translate3d(var(--triage-to-x), var(--triage-to-y), 0) rotate(var(--triage-to-r))',
  },
});

const departReduced = stylex.keyframes({ from: { opacity: 1 }, to: { opacity: 0 } });

const styles = stylex.create({
  stage: {
    boxSizing: 'border-box',
    height: '100%',
    width: '100%',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[4],
    paddingInline: space[4],
    paddingBlock: space[6],
    overflowX: 'clip',
    overflowY: 'auto',
    containerType: 'inline-size',
    containerName: 'triage-stage',
  },
  arena: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[8],
    flex: '1 1 0%',
    minHeight: '420px',
    maxHeight: '760px',
    width: '100%',
  },
  // The front card is what the page is centred on; the fan hangs off its right.
  stack: {
    position: 'relative',
    height: '100%',
    width: '100%',
    maxWidth: `${680 + FAN_X * VISIBLE_WAITING}px`,
    minWidth: 0,
  },
  slot: {
    position: 'absolute',
    left: 0,
    right: `${FAN_X * VISIBLE_WAITING}px`,
    bottom: 0,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    overflow: 'hidden',
    transformOrigin: '50% 115%',
    transitionProperty: {
      default: 'transform, opacity, background-color',
      [REDUCED_MOTION]: 'none',
    },
    transitionDuration: '420ms',
    transitionTimingFunction: SETTLE,
    willChange: 'transform',
  },
  // Paper under one light: each card back is a step nearer the desk.
  front: {
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.large,
    cursor: 'grab',
    touchAction: 'pan-y',
    userSelect: 'none',
  },
  waiting: {
    backgroundColor: `color-mix(in oklab, ${colors.raisedBackground}, ${colors.background} 35%)`,
    boxShadow: shadow.popover,
  },
  waitingFar: {
    backgroundColor: `color-mix(in oklab, ${colors.raisedBackground}, ${colors.background} 60%)`,
    boxShadow: shadow.popover,
  },
  dragging: { cursor: 'grabbing', transitionProperty: 'none' },
  following: { transitionProperty: 'none' },
  dealt: {
    animationName: { default: deal, [REDUCED_MOTION]: 'none' },
    animationDuration: '480ms',
    animationTimingFunction: SETTLE,
    animationFillMode: 'backwards',
  },
  departing: {
    zIndex: 20,
    pointerEvents: 'none',
    boxShadow: shadow.large,
    backgroundColor: colors.raisedBackground,
    animationName: { default: depart, [REDUCED_MOTION]: departReduced },
    animationDuration: { default: `${DEPART_MS}ms`, [REDUCED_MOTION]: '120ms' },
    animationTimingFunction: 'cubic-bezier(0.4, 0, 0.7, 0.4)',
    animationFillMode: 'forwards',
  },
  verdict: {
    position: 'absolute',
    top: '54px',
    right: space[6],
    zIndex: 5,
    transformOrigin: '100% 0',
    maxWidth: '70%',
    paddingBlock: space[2],
    paddingInline: space[4],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontSize: 'calc(var(--ui-font-size, 14px) * 20 / 14)',
    lineHeight: 1.3,
    fontWeight: 600,
    letterSpacing: '-0.015em',
    pointerEvents: 'none',
    boxShadow: shadow.popover,
    transitionProperty: 'scale',
    transitionDuration: duration.regular,
    transitionTimingFunction: SETTLE,
  },
  verdictArmed: { scale: '1.12' },
  verdictLeft: {
    backgroundColor: colors.label,
    color: colors.background,
  },
  verdictRight: {
    backgroundColor: colors.accent,
    color: colors.onAccent,
  },
  direction: {
    display: { default: 'none', [WIDE_STAGE]: 'inline-flex' },
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '88px',
    height: '56px',
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: 'transparent',
    color: { default: colors.tertiaryLabel, ':hover': colors.label },
    cursor: 'pointer',
    transitionProperty: 'color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  directionArt: {
    display: 'block',
    width: '64px',
    height: '16px',
    overflow: 'visible',
    transitionProperty: 'transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  directionLeftOn: { color: colors.label },
  directionRightOn: { color: colors.accent },
  dockWrap: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: `${680 + FAN_X * VISIBLE_WAITING}px`,
    paddingInlineEnd: `${FAN_X * VISIBLE_WAITING}px`,
    flexShrink: 0,
  },
  dock: { display: 'flex', flexDirection: 'column', gap: space[3] },
  verdicts: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
    gap: space[3],
  },
  verdictButton: { width: '100%', minWidth: 0, height: '40px' },
  buttonFace: {
    display: 'grid',
    gridTemplateColumns: '16px minmax(0, 1fr) 16px',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
  },
  buttonLabel: {
    gridColumn: 2,
    textAlign: 'center',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  split: { display: 'flex', minWidth: 0 },
  splitMain: { flex: '1 1 0%', borderStartEndRadius: 0, borderEndEndRadius: 0 },
  splitMenu: {
    height: '40px',
    width: '40px',
    marginInlineStart: '1px',
    borderStartStartRadius: 0,
    borderEndStartRadius: 0,
  },
  preset: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    width: '100%',
  },
  replyTrailing: { display: 'inline-flex', alignItems: 'center', gap: space[2] },
  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: '24px',
    paddingInlineStart: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  icon: { width: '16px', height: '16px', flexShrink: 0 },
  smallIcon: { width: '14px', height: '14px', flexShrink: 0 },
});

type Direction = 'left' | 'right';
type Exit = Direction | 'skip';

interface Departure {
  id: number;
  card: TriageCard;
  style: CSSProperties;
}

const EXIT_TO: Record<Exit, readonly [x: string, y: string, r: string]> = {
  left: ['-125%', '24px', '-14deg'],
  right: ['125%', '24px', '14deg'],
  skip: ['0px', '90px', '0deg'],
};

function dragPose(offset: number) {
  return { y: Math.min(16, Math.abs(offset) * 0.05), r: offset * 0.022 };
}

/** The arrows either side of the deck: where a card goes if you push it that way. */
function DirectionArrow({
  direction,
  progress,
  label,
  onClick,
}: {
  direction: Direction;
  progress: number;
  label: string;
  onClick: () => void;
}) {
  const sign = direction === 'left' ? -1 : 1;
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      {...stylex.props(
        styles.direction,
        progress >= 0.4 && (direction === 'left' ? styles.directionLeftOn : styles.directionRightOn)
      )}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 64 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        {...stylex.props(styles.directionArt)}
        style={{ transform: `translateX(${sign * progress * 14}px)` }}
      >
        <path d={direction === 'left' ? 'M63 8H2M9 1.5 2 8l7 6.5' : 'M1 8h61M55 1.5 62 8l-7 6.5'} />
      </svg>
    </button>
  );
}

/** Keys typed into a field, or used to move inside an open list, are not decisions. */
function ownsArrowKeys(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"], [role="tablist"], [role="dialog"], [aria-expanded="true"][aria-haspopup]'
    ) !== null
  );
}

export function TriageDeck({
  cards,
  settings,
  rightAction,
  copy,
  members,
  replyText,
  onReplyTextChange,
  onDecide,
  onChooseRightAction,
  onReply,
  onSkip,
  onAssign,
  onOpenSession,
}: {
  /** Never empty: the screen shows its own empty state. */
  cards: readonly TriageCard[];
  settings: TriageSettings;
  rightAction: TriageActionPreset;
  copy: FeedbackTriageCopy;
  members: readonly WorkspaceMemberSummary[];
  replyText: string;
  onReplyTextChange: (next: string) => void;
  onDecide: (card: TriageCard, direction: Direction, preset: TriageActionPreset) => void;
  onChooseRightAction: (id: string) => void;
  onReply: (card: TriageCard, reply: string) => void;
  onSkip: (card: TriageCard) => void;
  onAssign: (card: TriageCard, member: WorkspaceMemberSummary | null) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const front = cards[0]!;
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [departures, setDepartures] = useState<readonly Departure[]>([]);
  const dragRef = useRef<{
    x: number;
    y: number;
    locked: boolean;
    lastX: number;
    lastT: number;
    velocity: number;
  } | null>(null);
  const replyRef = useRef<HTMLInputElement | null>(null);
  const departureId = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, []);

  /**
   * The decision is recorded at once and the card that leaves is only a picture
   * of it, so the next card is live immediately and quick keys never drop one.
   */
  const sendAway = useCallback((card: TriageCard, exit: Exit, fromOffset: number) => {
    const id = ++departureId.current;
    const from = dragPose(fromOffset);
    const [toX, toY, toR] = EXIT_TO[exit];
    const style = {
      top: STACK_TOP,
      '--triage-from-x': `${fromOffset}px`,
      '--triage-from-y': `${from.y}px`,
      '--triage-from-r': `${from.r}deg`,
      '--triage-to-x': toX,
      '--triage-to-y': toY,
      '--triage-to-r': toR,
    } as CSSProperties;
    setDepartures((prev) => [...prev, { id, card, style }]);
    setOffset(0);
    setDragging(false);
    dragRef.current = null;
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setDepartures((prev) => prev.filter((item) => item.id !== id));
    }, DEPART_MS);
    timers.current.add(timer);
  }, []);

  const decide = useCallback(
    (direction: Direction, preset?: TriageActionPreset, fromOffset = 0) => {
      sendAway(front, direction, fromOffset);
      onDecide(
        front,
        direction,
        direction === 'left' ? settings.leftAction : (preset ?? rightAction)
      );
    },
    [front, onDecide, rightAction, sendAway, settings.leftAction]
  );

  const skip = useCallback(() => {
    sendAway(front, 'skip', 0);
    onSkip(front);
  }, [front, onSkip, sendAway]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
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
  }, [decide, skip]);

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    // Presses on a control, a scrollbar or selectable text belong to them.
    if (event.target.closest('button, a, input, [role^="menu"], [data-text-selectable]')) return;
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      locked: false,
      lastX: event.clientX,
      lastT: event.timeStamp,
      velocity: 0,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = event.clientX - drag.x;
    if (!drag.locked) {
      const dy = event.clientY - drag.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < LOCK_PX) return;
      if (Math.abs(dy) >= Math.abs(dx)) {
        dragRef.current = null;
        return;
      }
      drag.locked = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }
    const dt = event.timeStamp - drag.lastT;
    if (dt > 0) drag.velocity = (event.clientX - drag.lastX) / dt;
    drag.lastX = event.clientX;
    drag.lastT = event.timeStamp;
    setOffset(dx);
  };

  const endDrag = () => {
    dragRef.current = null;
    setDragging(false);
    setOffset(0);
  };

  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag?.locked) {
      endDrag();
      return;
    }
    const dx = event.clientX - drag.x;
    const resting = event.timeStamp - drag.lastT > 80;
    const flicked =
      !resting &&
      Math.abs(dx) > FLICK_MIN_PX &&
      Math.abs(drag.velocity) > FLICK_PX_PER_MS &&
      Math.sign(drag.velocity) === Math.sign(dx);
    if (Math.abs(dx) >= COMMIT_PX || flicked) {
      decide(dx < 0 ? 'left' : 'right', undefined, dx);
    } else {
      endDrag();
    }
  };

  const submitReply = (event: FormEvent) => {
    event.preventDefault();
    const reply = replyText.trim();
    if (!reply) return;
    sendAway(front, 'right', 0);
    onReply(front, reply);
  };

  const progress = Math.min(1, Math.abs(offset) / COMMIT_PX);
  const leftProgress = offset < 0 ? progress : 0;
  const rightProgress = offset > 0 ? progress : 0;
  const hasReply = replyText.trim().length > 0;
  const leftLabel = settings.leftAction.label;

  const faceProps = {
    copy,
    members,
    leftLabel,
    rightLabel: rightAction.label,
    onAssign,
    onOpenSession,
  };

  return (
    <div {...stylex.props(styles.stage)}>
      <div {...stylex.props(styles.arena)}>
        <DirectionArrow
          direction="left"
          progress={leftProgress}
          label={leftLabel}
          onClick={() => decide('left')}
        />

        <div {...stylex.props(styles.stack)}>
          {cards.slice(0, VISIBLE_WAITING + 2).map((card, index) => {
            const isFront = index === 0;
            // The card after the last visible one waits, unseen, where it will appear.
            const depth = Math.min(index, VISIBLE_WAITING);
            const lift = isFront ? 0 : index > VISIBLE_WAITING ? depth : depth - progress;
            const pose = dragPose(offset);
            const style: CSSProperties = {
              top: STACK_TOP,
              zIndex: 10 - index,
              transform: isFront
                ? `translate3d(${offset}px, ${pose.y}px, 0) rotate(${pose.r}deg)`
                : `translate3d(${lift * FAN_X}px, ${-lift * CARD_TAB_HEIGHT}px, 0)`,
              opacity: index > VISIBLE_WAITING ? 0 : 1,
              animationDelay: `${(VISIBLE_WAITING - depth) * 70}ms`,
            };
            return (
              <article
                key={card.sourceKey}
                data-testid={isFront ? 'triage-active-card' : undefined}
                inert={!isFront}
                {...(isFront
                  ? { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: endDrag }
                  : {})}
                {...stylex.props(
                  styles.slot,
                  index <= VISIBLE_WAITING && styles.dealt,
                  isFront ? styles.front : index === 1 ? styles.waiting : styles.waitingFar,
                  dragging && (isFront ? styles.dragging : styles.following)
                )}
                style={style}
              >
                <TriageCardFace card={card} front={isFront} {...faceProps} />
                {isFront && offset !== 0 ? (
                  <div
                    aria-hidden="true"
                    style={{ opacity: Math.min(1, progress * 1.4) }}
                    {...stylex.props(
                      styles.verdict,
                      offset < 0 ? styles.verdictLeft : styles.verdictRight,
                      progress >= 1 && styles.verdictArmed
                    )}
                  >
                    {offset < 0 ? leftLabel : rightAction.label}
                  </div>
                ) : null}
              </article>
            );
          })}

          {departures.map(({ id, card, style }) => (
            <div
              key={id}
              aria-hidden="true"
              inert
              {...stylex.props(styles.slot, styles.departing)}
              style={style}
            >
              <TriageCardFace card={card} front {...faceProps} />
            </div>
          ))}
        </div>

        <DirectionArrow
          direction="right"
          progress={rightProgress}
          label={rightAction.label}
          onClick={() => decide('right')}
        />
      </div>

      <div {...stylex.props(styles.dockWrap)}>
        <div {...stylex.props(styles.dock)}>
          <div {...stylex.props(styles.verdicts)}>
            <Button
              size="large"
              variant="secondary"
              data-testid="triage-left-action"
              xstyle={styles.verdictButton}
              onClick={() => decide('left')}
            >
              <span {...stylex.props(styles.buttonFace)}>
                <ArrowLeft aria-hidden="true" {...stylex.props(styles.icon)} />
                <span {...stylex.props(styles.buttonLabel)}>{leftLabel}</span>
              </span>
            </Button>

            <div {...stylex.props(styles.split)}>
              <Button
                size="large"
                variant="primary"
                data-testid="triage-right-action"
                xstyle={[styles.verdictButton, styles.splitMain]}
                onClick={() => decide('right')}
              >
                <span {...stylex.props(styles.buttonFace)}>
                  <span {...stylex.props(styles.buttonLabel)}>{rightAction.label}</span>
                  <ArrowRight aria-hidden="true" {...stylex.props(styles.icon)} />
                </span>
              </Button>
              <Menu.Root>
                <Menu.Trigger
                  render={
                    <Button
                      icon
                      size="large"
                      variant="primary"
                      aria-label={copy.actions.chooseRightAction}
                      data-testid="triage-right-action-menu"
                      xstyle={styles.splitMenu}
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
                        onChooseRightAction(preset.id);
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

          <form onSubmit={submitReply}>
            <Input
              ref={replyRef}
              size="large"
              controlHeight={40}
              value={replyText}
              placeholder={copy.actions.customReplyPlaceholder}
              aria-label={copy.actions.customReplyAction}
              data-testid="triage-custom-reply-input"
              onChange={(event) => onReplyTextChange(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') event.currentTarget.blur();
              }}
              trailing={
                <span {...stylex.props(styles.replyTrailing)}>
                  {hasReply ? null : <Kbd>/</Kbd>}
                  <Button
                    type="submit"
                    size="medium"
                    variant={hasReply ? 'primary' : 'ghost'}
                    disabled={!hasReply}
                    data-testid="triage-custom-reply-submit"
                  >
                    {copy.actions.send}
                  </Button>
                </span>
              }
            />
          </form>

          <div {...stylex.props(styles.footer)}>
            <span>{copy.status.remaining(cards.length)}</span>
            <Button size="mini" variant="ghost" onClick={skip}>
              {copy.actions.skip}
              <Kbd>S</Kbd>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
