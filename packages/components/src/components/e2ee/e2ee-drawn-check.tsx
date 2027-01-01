import * as stylex from '@stylexjs/stylex';
import { duration, ease } from '@lody/ui/tokens/scales.stylex';

const draw = stylex.keyframes({ from: { strokeDashoffset: 1 }, to: { strokeDashoffset: 0 } });

const styles = stylex.create({
  mark: {
    flexShrink: 0,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  },
  drawn: {
    strokeDasharray: 1,
    animationName: { default: draw, '@media (prefers-reduced-motion: reduce)': 'none' },
    animationDuration: duration.slow,
    animationTimingFunction: ease.standard,
    animationFillMode: 'backwards',
  },
  late: { animationDelay: duration.regular },
});

/** A check mark that is drawn once, for something that was just done. */
export function E2eeDrawnCheck({
  size,
  label,
  drawn = true,
  late = false,
  xstyle,
}: {
  size: number;
  /** Absent where the text beside it says the same. */
  label?: string;
  /** Off for a result that was there before. */
  drawn?: boolean;
  /** Waits for a closing dialog to uncover it. */
  late?: boolean;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      {...stylex.props(styles.mark, xstyle)}
    >
      <path
        d="m4 12 5 5L20 6"
        pathLength={1}
        {...stylex.props(drawn && styles.drawn, drawn && late && styles.late)}
      />
    </svg>
  );
}
