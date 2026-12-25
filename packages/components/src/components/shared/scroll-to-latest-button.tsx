import { Button } from '@lody/ui/button';
import { button as buttonTokens } from '@lody/ui/button/button.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, radius, space } from '@lody/ui/tokens/scales.stylex';
import * as stylex from '@stylexjs/stylex';
import { ArrowDown } from 'lucide-react';
import { themeColors } from '../../style/theme-colors.stylex';

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';
const HOVER_WITH_MOTION = '@media (hover: hover) and (prefers-reduced-motion: no-preference)';

const orbitSpin = stylex.keyframes({
  to: { transform: 'rotate(360deg)' },
});

const LIGHT_REST_SHADOW =
  '0 0 0 0.5px hsl(var(--border) / 1), 0 1px 2px hsl(0 0% 11% / 0.06), 0 2px 6px -2px hsl(0 0% 11% / 0.08)';
const LIGHT_FOCUS_SHADOW = `0 0 0 ${buttonTokens.ringWidth} ${buttonTokens.ring}, 0 0 0 0.5px hsl(var(--border) / 1), 0 1px 2px hsl(0 0% 11% / 0.06)`;
const DARK_REST_SHADOW =
  'inset 0 1px 0 hsl(0 0% 100% / 0.08), 0 0 0 0.5px color-mix(in oklab, hsl(var(--foreground)) 14%, transparent), 0 2px 6px hsl(0 0% 0% / 0.45)';
const DARK_FOCUS_SHADOW = `0 0 0 ${buttonTokens.ringWidth} ${buttonTokens.ring}, inset 0 1px 0 hsl(0 0% 100% / 0.08), 0 2px 6px hsl(0 0% 0% / 0.45)`;

const styles = stylex.create({
  button: {
    position: 'relative',
    pointerEvents: 'auto',
    borderRadius: radius.full,
    backgroundColor: {
      default: colors.raisedBackground,
      '@media (hover: hover)': { default: null, ':hover': themeColors.secondary },
    },
    backgroundImage: 'none',
    color: themeColors.foreground,
    boxShadow: {
      default: LIGHT_REST_SHADOW,
      ':focus-visible': LIGHT_FOCUS_SHADOW,
    },
    transitionProperty: {
      default: 'background-color, color, box-shadow, transform',
      [REDUCED_MOTION]: 'background-color, color, box-shadow',
    },
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
    transform: {
      default: null,
      ':active': 'scale(0.96)',
      [REDUCED_MOTION]: 'none',
    },
  },
  touchTarget: {
    display: { default: 'none', '@media (pointer: coarse)': 'block' },
    position: 'absolute',
    inset: -6,
    borderRadius: radius.full,
  },
  buttonDark: {
    backgroundColor: {
      default: themeColors.secondary,
      '@media (hover: hover)': { default: null, ':hover': themeColors.hover },
    },
    color: themeColors.secondaryForeground,
    boxShadow: {
      default: DARK_REST_SHADOW,
      ':focus-visible': DARK_FOCUS_SHADOW,
    },
  },
  // The indeterminate working arc orbits on a block HTML wrapper, not on an SVG
  // element. Chromium falls back to main-thread repaints for SVG transform
  // animations on DPR !== 1 displays (crbug.com/1186312), matching
  // `AgentReadinessMark` and `@lody/ui/spinner`.
  orbit: {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
    transformOrigin: '50% 50%',
    willChange: 'transform',
    animationName: {
      default: orbitSpin,
      [REDUCED_MOTION]: 'none',
    },
    animationDuration: '1400ms',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
  },
  orbitSvg: {
    display: 'block',
    width: '100%',
    height: '100%',
  },
  orbitArc: {
    stroke: themeColors.primary,
    strokeDasharray: {
      default: '24 96',
      [REDUCED_MOTION]: 'none',
    },
    strokeOpacity: {
      default: 0.9,
      [REDUCED_MOTION]: 0.42,
    },
  },
  icon: {
    position: 'relative',
    width: space[4],
    height: space[4],
    transitionProperty: {
      default: 'transform',
      [REDUCED_MOTION]: 'none',
    },
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
    transform: {
      default: null,
      [HOVER_WITH_MOTION]: {
        default: null,
        [stylex.when.ancestor(':hover')]: 'translateY(1.5px)',
      },
    },
  },
  iconSmall: {
    width: 14,
    height: 14,
  },
});

export interface ScrollToLatestButtonProps {
  /** Gates the rotating compositor layer so exit transitions do not animate off-screen. */
  visible?: boolean;
  isDark: boolean;
  working: boolean;
  size?: 'small' | 'medium';
  ariaLabel: string;
  onClick: () => void;
  xstyle?: stylex.StyleXStyles;
}

/**
 * Shared scroll-to-latest control for main sessions and Bot IM streams.
 * Keeps the downward arrow permanently visible as the primary click affordance
 * and encodes live agent work orthogonally on the outer rim.
 */
export function ScrollToLatestButton({
  visible = true,
  isDark,
  working,
  size = 'medium',
  ariaLabel,
  onClick,
  xstyle,
}: ScrollToLatestButtonProps) {
  const showWorkingRing = visible && working;

  return (
    <Button
      type="button"
      variant="secondary"
      icon
      size={size}
      shape="pill"
      data-scroll-to-latest={visible ? '' : undefined}
      xstyle={[stylex.defaultMarker(), styles.button, isDark && styles.buttonDark, xstyle]}
      onClick={onClick}
      aria-label={ariaLabel}
    >
      <span {...stylex.props(styles.touchTarget)} aria-hidden="true" />
      {showWorkingRing ? (
        <span data-scroll-to-latest-working-ring="" {...stylex.props(styles.orbit)} aria-hidden="true">
          <svg viewBox="0 0 32 32" fill="none" {...stylex.props(styles.orbitSvg)}>
            <circle
              cx="16"
              cy="16"
              r="15.25"
              strokeWidth={1.5}
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
              {...stylex.props(styles.orbitArc)}
            />
          </svg>
        </span>
      ) : null}
      <ArrowDown
        {...stylex.props(styles.icon, size === 'small' && styles.iconSmall)}
        aria-hidden="true"
      />
    </Button>
  );
}
