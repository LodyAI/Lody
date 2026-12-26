import * as stylex from '@stylexjs/stylex';
import jellyfishSmall from '@/assets/annual-review/jellyfish-small.webp';

const STILL = '@media (prefers-reduced-motion: reduce)';

/** One stroke of swimming: gather, push off, glide. */
const stroke = stylex.keyframes({
  '0%': { transform: 'none' },
  '22%': { transform: 'translateY(1px) scale(1.07,.92)' },
  '52%': { transform: 'translateY(-4px) scale(.93,1.08) rotate(5deg)' },
  '100%': { transform: 'translateY(-2px) rotate(5deg)' },
});

const styles = stylex.create({
  /* Larger than the line icons beside it, and allowed past their box: it is a painting. */
  jellyfish: {
    display: 'block',
    flexShrink: 0,
    width: '26px',
    height: '26px',
    maxWidth: 'none',
    pointerEvents: 'none',
    transformOrigin: '50% 30%',
    transitionProperty: 'transform',
    transitionDuration: '.4s',
    transitionTimingFunction: 'cubic-bezier(.2,0,0,1)',
  },
  swims: {
    transform: {
      default: 'none',
      [stylex.when.ancestor(':hover')]: {
        default: 'translateY(-2px) rotate(5deg)',
        [STILL]: 'none',
      },
    },
    animationName: {
      default: 'none',
      [stylex.when.ancestor(':hover')]: { default: stroke, [STILL]: 'none' },
    },
    animationDuration: '.72s',
    animationTimingFunction: 'cubic-bezier(.3,0,.2,1)',
  },
});

/** The film's jellyfish, waiting in the sidebar. It takes one stroke upwards when pointed at. */
export function SidebarJellyfish() {
  return (
    <img
      src={jellyfishSmall}
      alt=""
      draggable={false}
      {...stylex.props(styles.jellyfish, styles.swims)}
    />
  );
}
