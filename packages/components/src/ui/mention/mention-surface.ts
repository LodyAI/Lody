import * as stylex from '@stylexjs/stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { popup } from '@lody/ui/popup/popup.tokens.stylex';
import {
  control,
  corner,
  duration,
  ease,
  radius,
  space,
  text,
} from '@lody/ui/tokens/scales.stylex';

/**
 * Opacity-only entrance under reduced motion so the mobile docked surface
 * appears without spatial translation.
 */
const fade = stylex.keyframes({
  from: { opacity: 0 },
  to: { opacity: 1 },
});

/**
 * Mobile docked strip entrance: rises from below toward the composer it sits
 * on. Desktop floating popups drive interruptible open and close transitions
 * via Framer Motion in `mention-content.tsx` instead of CSS keyframes.
 */
const mobileRise = stylex.keyframes({
  from: { opacity: 0, transform: 'translateY(4px)' },
  to: { opacity: 1, transform: 'none' },
});

/**
 * The mention menu reuses the popup family's semantic highlight. Desktop and mobile share it; only the container's placement
 * differs. StyleX cannot read `data-highlighted`, so a row's highlight is read
 * from the mention context and applied as a class.
 */
export const mentionSurface = stylex.create({
  /** The floating rung: raised fill, the popover shadow, 4px in to the rows. */
  surface: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    padding: space[1],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.popover,
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 400,
    letterSpacing: text.controlTracking,
    outlineStyle: 'none',
  },
  mobileEnter: {
    animationName: {
      default: fade,
      '@media (prefers-reduced-motion: no-preference)': mobileRise,
    },
    animationDuration: duration.regular,
    animationTimingFunction: ease.standard,
  },
  /** A row: a 28px minimum control that keeps wrapped content in its box. */
  item: {
    boxSizing: 'border-box',
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
    minHeight: control.small,
    // The list is a capped vertical flexbox. Keep a wrapped subtitle from
    // shrinking the row back to the minimum and painting over its neighbour.
    flexShrink: 0,
    paddingInline: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: 'transparent',
    color: colors.label,
    cursor: 'default',
    userSelect: 'none',
    outlineStyle: 'none',
    // The fill says where the keyboard is; a row never takes the shell's ring.
    boxShadow: 'none',
    scrollMarginBlock: space[1],
    // No transition: the highlight follows the pointer and the arrow keys.
  },
  itemHighlighted: { backgroundColor: popup.highlight },
  /**
   * A disabled row stays legible, because it explains why it cannot be picked:
   * it takes no pointer, and the menu mutes its words, not the whole row.
   */
  itemDisabled: { pointerEvents: 'none' },
});
