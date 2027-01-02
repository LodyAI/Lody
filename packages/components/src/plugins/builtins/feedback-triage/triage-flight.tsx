import { useEffect, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type MotionValue,
} from 'framer-motion';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space } from '@lody/ui/tokens/scales.stylex';
import type { TriageCard } from '@lody/shared/plugins/feedback-triage';

/** Past this distance, letting go decides the card. */
export const COMMIT_PX = 120;
export const FLIGHT_MS = 640;

const SLAM = 'cubic-bezier(0.34, 1.8, 0.64, 1)';
const SPARKS = 14;

type Side = 'left' | 'right';
export type Exit = Side | 'close' | 'skip' | 'reply';

export interface FlightSpec {
  id: number;
  card: TriageCard;
  exit: Exit;
  label: string;
  /** Where the stack sits inside the stage. */
  box: { left: number; top: number; width: number; height: number };
  stage: { width: number; height: number };
  from: { x: number; y: number; grip: number };
  /** px per ms at release. */
  velocity: { x: number; y: number };
}

export interface BurstSpec {
  id: number;
  side: Side;
  x: number;
  y: number;
}

/** Degrees of swing for a card pulled `x` px, held high (1) or low (negative). */
export function tiltOf(x: number, grip: number): number {
  return Math.max(-22, Math.min(22, x * 0.036 * grip));
}

const styles = stylex.create({
  wash: { position: 'absolute', inset: 0, zIndex: 4, pointerEvents: 'none' },
  washLeft: {
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 16%, transparent)`,
  },
  washRight: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 16%, transparent)`,
  },
  verdict: {
    position: 'absolute',
    top: '44px',
    zIndex: 5,
    maxWidth: '72%',
    pointerEvents: 'none',
  },
  // A card pulled right shows its answer on the edge that is still in view.
  verdictLeft: { right: space[8] },
  verdictRight: { left: space[8] },
  stamp: {
    display: 'block',
    paddingBlock: space[2],
    paddingInline: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    fontSize: 'calc(var(--ui-font-size, 14px) * 34 / 14)',
    lineHeight: 1.2,
    fontWeight: 700,
    letterSpacing: '-0.025em',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.background,
    boxShadow: shadow.popover,
    scale: '1',
    transitionProperty: 'scale',
    transitionDuration: '260ms',
    transitionTimingFunction: SLAM,
  },
  stampLeft: { backgroundColor: colors.destructive, rotate: '10deg' },
  stampRight: { backgroundColor: colors.success, rotate: '-10deg' },
  stampArmed: { scale: '1.16' },
  flight: {
    position: 'absolute',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    overflow: 'hidden',
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.large,
    willChange: 'transform',
  },
  burst: { position: 'absolute', width: 0, height: 0 },
  ring: {
    position: 'absolute',
    left: '-30px',
    top: '-30px',
    width: '60px',
    height: '60px',
    borderRadius: radius.full,
  },
  ringLeft: { boxShadow: `inset 0 0 0 5px ${colors.destructive}` },
  ringRight: { boxShadow: `inset 0 0 0 5px ${colors.success}` },
  spark: {
    position: 'absolute',
    left: '-4px',
    top: '-4px',
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
  },
  sparkLeft: { backgroundColor: colors.destructive },
  sparkRight: { backgroundColor: colors.success },
});

/** The whole card takes the colour of the answer it is being pulled to. */
export function Wash({ side, heat }: { side: Side; heat: MotionValue<number> }) {
  return (
    <motion.div
      aria-hidden="true"
      {...stylex.props(styles.wash, side === 'left' ? styles.washLeft : styles.washRight)}
      style={{ opacity: heat }}
    />
  );
}

export function Verdict({
  side,
  heat,
  armed,
  children,
}: {
  side: Side;
  heat: MotionValue<number>;
  /** Letting go now decides. */
  armed: boolean;
  children: ReactNode;
}) {
  const opacity = useTransform(heat, [0.12, 0.6], [0, 1]);
  const scale = useTransform(heat, [0, 1], [1.5, 1]);
  return (
    <motion.div
      aria-hidden="true"
      {...stylex.props(styles.verdict, side === 'left' ? styles.verdictLeft : styles.verdictRight)}
      style={{ opacity, scale, transformOrigin: side === 'left' ? '100% 0%' : '0% 0%' }}
    >
      <span
        {...stylex.props(
          styles.stamp,
          side === 'left' ? styles.stampLeft : styles.stampRight,
          armed && styles.stampArmed
        )}
      >
        {children}
      </span>
    </motion.div>
  );
}

/** A decided card on its way out: thrown at the speed it was let go, or wound up first. */
export function Flight({ flight, children }: { flight: FlightSpec; children: ReactNode }) {
  const reduced = useReducedMotion();
  const { exit, from, velocity, stage, box } = flight;
  const x = useMotionValue(from.x);
  const y = useMotionValue(from.y);
  const scale = useMotionValue(1);
  const opacity = useMotionValue(1);
  const heat = useMotionValue(Math.min(1, Math.abs(from.x) / COMMIT_PX));
  const rotate = useTransform(x, (value) => (reduced ? 0 : tiltOf(value, from.grip)));
  const side: Side | null =
    exit === 'skip' ? null : exit === 'left' || exit === 'close' ? 'left' : 'right';

  useEffect(() => {
    if (reduced) {
      const fade = animate(opacity, 0, { duration: 0.12 });
      return () => fade.stop();
    }
    const running: { stop: () => void }[] = [];
    if (exit === 'left' || exit === 'close' || exit === 'right') {
      const sign = exit === 'right' ? 1 : -1;
      const out = sign * (stage.width / 2 + box.width * 0.7);
      running.push(animate(heat, 1, { duration: 0.12 }));
      if (from.x !== 0) {
        running.push(
          animate(x, out, {
            type: 'spring',
            stiffness: 120,
            damping: 22,
            velocity: velocity.x * 1000,
          }),
          animate(y, from.y + velocity.y * 260 + 30, { duration: 0.6, ease: 'easeOut' })
        );
      } else {
        running.push(
          animate(x, [0, -sign * 26, out], {
            duration: 0.58,
            times: [0, 0.26, 1],
            ease: ['easeOut', [0.5, 0, 0.8, 0.5]],
          }),
          animate(y, [0, -8, 50], { duration: 0.58, times: [0, 0.26, 1] })
        );
      }
    } else if (exit === 'reply') {
      running.push(
        animate(heat, 1, { duration: 0.12 }),
        animate(y, [0, 16, -(box.top + box.height + 40)], {
          duration: 0.58,
          times: [0, 0.24, 1],
          ease: ['easeOut', [0.5, 0, 0.8, 0.5]],
        }),
        animate(scale, [1, 0.97, 0.8], { duration: 0.58, times: [0, 0.24, 1] })
      );
    } else {
      running.push(
        animate(y, 150, { duration: 0.32, ease: 'easeIn' }),
        animate(scale, 0.88, { duration: 0.32, ease: 'easeIn' }),
        animate(opacity, 0, { duration: 0.28, delay: 0.04 })
      );
    }
    return () => running.forEach((item) => item.stop());
    // A flight is fixed when it starts; its spec never changes under the same key.
  }, [box, exit, from, heat, opacity, reduced, scale, stage, velocity, x, y]);

  return (
    <motion.div
      {...stylex.props(styles.flight)}
      style={{ ...box, x, y, scale, rotate, opacity, transformOrigin: '50% 100%' }}
    >
      {children}
      {side ? (
        <>
          <Wash side={side} heat={heat} />
          <Verdict side={side} heat={heat} armed>
            {flight.label}
          </Verdict>
        </>
      ) : null}
    </motion.div>
  );
}

/** The chosen button answers back: one ring and a spray of sparks. */
export function Burst({ burst }: { burst: BurstSpec }) {
  const left = burst.side === 'left';
  return (
    <div {...stylex.props(styles.burst)} style={{ left: burst.x, top: burst.y }}>
      <motion.span
        {...stylex.props(styles.ring, left ? styles.ringLeft : styles.ringRight)}
        initial={{ scale: 0.8, opacity: 0.8 }}
        animate={{ scale: 2.5, opacity: 0 }}
        transition={{ duration: 0.5, ease: 'easeOut' }}
      />
      {Array.from({ length: SPARKS }, (_, index) => {
        const angle = (index / SPARKS) * Math.PI * 2;
        const reach = index % 2 === 0 ? 86 : 58;
        return (
          <motion.span
            key={index}
            {...stylex.props(styles.spark, left ? styles.sparkLeft : styles.sparkRight)}
            initial={{ x: Math.cos(angle) * 26, y: Math.sin(angle) * 26, scale: 1, opacity: 1 }}
            animate={{
              x: Math.cos(angle) * reach,
              y: Math.sin(angle) * reach,
              scale: index % 2 === 0 ? 0.3 : 0.6,
              opacity: 0,
            }}
            transition={{ duration: 0.55, ease: [0.16, 1, 0.3, 1] }}
          />
        );
      })}
    </div>
  );
}
