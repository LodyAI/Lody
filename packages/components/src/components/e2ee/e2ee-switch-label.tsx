import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { duration, ease } from '@lody/ui/tokens/scales.stylex';

const appear = stylex.keyframes({ from: { opacity: 0 } });
// Two names for one motion: a new name is what starts it again.
const leave = stylex.keyframes({ from: { opacity: 1, visibility: 'visible' }, to: { opacity: 0 } });
const leaveAgain = stylex.keyframes({
  from: { opacity: 1, visibility: 'visible' },
  to: { opacity: 0, visibility: 'hidden' },
});

const styles = stylex.create({
  labels: {
    display: 'grid',
    minWidth: 0,
    '::after': {
      content: 'attr(data-alternative)',
      gridArea: '1 / 1',
      visibility: 'hidden',
      animationDuration: duration.fast,
      animationTimingFunction: ease.standard,
    },
  },
  toAlternate: { '::after': { animationName: leave } },
  toInitial: { '::after': { animationName: leaveAgain } },
  current: { gridArea: '1 / 1' },
  arriving: {
    animationName: appear,
    animationDuration: duration.regular,
    animationDelay: '50ms',
    animationFillMode: 'backwards',
    animationTimingFunction: ease.standard,
  },
});

/** Reserve the larger translation in both directions without reading out both labels. */
export function E2eeSwitchLabel({
  active,
  initial,
  alternate,
}: {
  active: boolean;
  initial: string;
  alternate: string;
}) {
  const [first] = useState(active);
  const [switched, setSwitched] = useState(false);
  if (active !== first && !switched) setSwitched(true);
  return (
    <span
      {...stylex.props(styles.labels, switched && (active ? styles.toAlternate : styles.toInitial))}
      data-alternative={active ? initial : alternate}
    >
      <span key={String(active)} {...stylex.props(styles.current, switched && styles.arriving)}>
        {active ? alternate : initial}
      </span>
    </span>
  );
}
