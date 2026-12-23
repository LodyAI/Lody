import * as stylex from '@stylexjs/stylex';
import { RefreshCw } from 'lucide-react';

const spin = stylex.keyframes({
  from: { transform: 'rotate(0deg)' },
  to: { transform: 'rotate(360deg)' },
});

const styles = stylex.create({
  // The glyph turns for as long as the machine is reading; reduced motion keeps
  // it still and lets the busy state and progress text speak.
  spinning: {
    animationName: spin,
    animationDuration: '0.9s',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
    '@media (prefers-reduced-motion: reduce)': { animationName: 'none' },
  },
});

/** The Provider refresh mark, shared by Settings rows and the composer's Agent list. */
export function RefreshGlyph({
  spinning = false,
  strokeWidth,
  xstyle,
}: {
  spinning?: boolean;
  strokeWidth?: number;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    <RefreshCw
      aria-hidden="true"
      strokeWidth={strokeWidth}
      {...stylex.props(xstyle, spinning && styles.spinning)}
    />
  );
}
