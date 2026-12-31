import { Button as BaseButton } from '@base-ui/react/button';
import * as stylex from '@stylexjs/stylex';
import {
  createContext,
  forwardRef,
  useContext,
  type ComponentProps,
  type CSSProperties,
} from 'react';
import { colors } from '../tokens/colors.stylex';
import { control, corner, duration, ease, radius, text } from '../tokens/scales.stylex';
import { button } from './button.tokens.stylex';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'solid' | 'destructive' | 'link';
export type ButtonSize = 'mini' | 'small' | 'medium' | 'large';
export type ButtonTone = 'neutral' | 'destructive';
export type ButtonShape = 'default' | 'pill';

type BaseProps = ComponentProps<typeof BaseButton>;

export interface ButtonProps extends Omit<BaseProps, 'className'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  tone?: ButtonTone;
  shape?: ButtonShape;
  icon?: boolean;
  /** Numbers are px; strings are CSS dimension values. Omission keeps size and variant defaults. */
  width?: string | number;
  height?: string | number;
  /** Outer label typography. Font-size numbers are px; line-height and weight stay numeric. */
  fontSize?: CSSProperties['fontSize'];
  lineHeight?: CSSProperties['lineHeight'];
  fontWeight?: CSSProperties['fontWeight'];
  /** Constant label and currentColor glyph ink, independent of the variant's fills. */
  labelColor?: CSSProperties['color'];
  /** Marks a button anchoring a floating popup: steadies press and holds its active fill while open. */
  'data-popup-trigger'?: string | boolean;
  xstyle?: stylex.StyleXStyles;
  className?: string;
}

const PRESS = { transform: 'translateY(1px)' };
const RING = `0 0 0 ${button.ringWidth} ${button.ring}`;
const PRESSED_EDGE = `0 0 0 0.5px ${button.pressedEdge}, inset 0 1px 1px ${button.pressedEdge}`;
const PRIMARY_HOVER = `color-mix(in oklab, ${button.primaryBackground}, ${button.primaryLabel} 12%)`;
const SECONDARY_HOVER = `color-mix(in oklab, ${button.secondaryBackground}, ${colors.label} 4%)`;
const SOLID_HOVER = `color-mix(in oklab, ${button.primaryBackground} 90%, transparent)`;
const DESTRUCTIVE_HOVER = `color-mix(in oklab, ${button.destructiveBackground}, ${colors.label} 10%)`;
const DESTRUCTIVE_TONE_HOVER = `color-mix(in oklab, ${colors.destructive} 10%, transparent)`;

const styles = stylex.create({
  base: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: button.gap,
    flexShrink: 0,
    whiteSpace: 'nowrap',
    boxSizing: 'border-box',
    margin: 0,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontWeight: 500,
    letterSpacing: text.controlTracking,
    lineHeight: text.subheadlineLeading,
    color: 'inherit',
    cursor: { default: 'pointer', ':disabled': 'default' },
    userSelect: 'none',
    textDecoration: 'none',
    // Round rather than the squircle: a spread box-shadow ring does not track
    // a superellipse corner (see the note in `field/well.ts`).
    cornerShape: corner.round,
    // Not an `outline`: the product shell resets every outline with
    // `!important`, which no layer order overrides, so the ring rides in the
    // same box-shadow as the variant's own edge. Each variant composes it,
    // because a box-shadow list cannot be added to from a second class.
    outlineStyle: 'none',
    opacity: { default: 1, ':disabled': control.disabledOpacity },
    pointerEvents: { default: 'auto', ':disabled': 'none' },
    transitionProperty: 'background-color, color, box-shadow, transform, opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  mini: {
    height: button.heightMini,
    paddingInline: button.paddingXMini,
    borderRadius: button.radiusMini,
    fontSize: button.textMini,
    lineHeight: text.footnoteLeading,
  },
  small: {
    height: button.heightSmall,
    paddingInline: button.paddingXSmall,
    borderRadius: button.radiusSmall,
    fontSize: button.text,
  },
  medium: {
    height: button.heightMedium,
    paddingInline: button.paddingXMedium,
    borderRadius: button.radiusMedium,
    fontSize: button.text,
  },
  large: {
    height: button.heightLarge,
    paddingInline: button.paddingXLarge,
    borderRadius: button.radiusMedium,
    fontSize: button.text,
  },
  /**
   * The box an icon-only button gives what is in it. It is drawn by the button
   * for the reason a menu row draws its leading box: this package's glyphs
   * state their size as 100% of whatever holds them, and StyleX has no
   * descendant selector with which a button could reach one. Without it a
   * 16px cross fills a 28px button edge to edge.
   */
  glyph: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: button.iconSize,
    height: button.iconSize,
  },
  iconMini: { width: button.heightMini, paddingInline: 0 },
  iconSmall: { width: button.heightSmall, paddingInline: 0 },
  iconMedium: { width: button.heightMedium, paddingInline: 0 },
  iconLarge: { width: button.heightLarge, paddingInline: 0 },
  // A pill drops the base squircle: at `radius.full` a squircle is a rounded
  // rectangle, not the stadium shape the shape name promises.
  pill: { borderRadius: radius.full, cornerShape: corner.round },
  primary: {
    backgroundColor: {
      default: button.primaryBackground,
      ':hover': PRIMARY_HOVER,
      ':disabled': button.primaryBackgroundDisabled,
    },
    backgroundImage: {
      default: button.primarySheen,
      ':active': button.primarySheenActive,
      ':disabled': button.primarySheenDisabled,
    },
    color: { default: button.primaryLabel, ':disabled': button.primaryLabelDisabled },
    boxShadow: {
      default: button.primaryEdge,
      ':focus-visible': `${RING}, ${button.primaryEdge}`,
      ':active': 'none',
      ':disabled': button.primaryEdgeDisabled,
    },
    filter: { default: 'none', ':hover': button.hoverFilter, ':active': button.activeFilter },
    transform: { default: 'none', ':active': PRESS.transform },
  },
  secondary: {
    backgroundColor: {
      default: button.secondaryBackground,
      ':hover': SECONDARY_HOVER,
      ':disabled': button.secondaryBackgroundDisabled,
    },
    backgroundImage: {
      default: button.secondarySheen,
      ':active': button.secondarySheenActive,
      ':disabled': button.secondarySheenDisabled,
    },
    color: { default: button.secondaryLabel, ':disabled': button.secondaryLabelDisabled },
    boxShadow: {
      default: button.secondaryShadow,
      ':focus-visible': `${RING}, ${button.secondaryShadow}`,
      // Pressed flush: the lift goes and the edge stays, sunk by one hair, so
      // a white button on a white card does not vanish under the finger.
      ':active': PRESSED_EDGE,
      ':disabled': button.secondaryShadowDisabled,
    },
    filter: { default: 'none', ':hover': button.hoverFilter, ':active': button.activeFilter },
    transform: { default: 'none', ':active': PRESS.transform },
  },
  ghost: {
    backgroundColor: { default: 'transparent', ':hover': button.ghostHover },
    color: { default: button.ghostLabel, ':hover': colors.label },
    boxShadow: { default: 'none', ':focus-visible': RING },
  },
  solid: {
    backgroundColor: {
      default: button.primaryBackground,
      '@media (hover: hover)': {
        default: null,
        ':hover': SOLID_HOVER,
      },
      ':disabled': button.primaryBackgroundDisabled,
    },
    backgroundImage: {
      default: button.solidSheen,
      ':active': button.solidSheenActive,
      ':disabled': button.solidSheenDisabled,
    },
    color: { default: button.primaryLabel, ':disabled': button.primaryLabelDisabled },
    boxShadow: {
      default: button.solidEdge,
      ':focus-visible': `${RING}, ${button.solidEdge}`,
      ':disabled': 'none',
    },
    filter: { default: 'none', ':hover': button.hoverFilter, ':active': button.activeFilter },
  },
  destructive: {
    backgroundColor: {
      default: button.destructiveBackground,
      ':hover': DESTRUCTIVE_HOVER,
      ':disabled': button.destructiveBackgroundDisabled,
    },
    backgroundImage: {
      default: button.destructiveSheen,
      ':active': button.destructiveSheenActive,
      ':disabled': button.destructiveSheenDisabled,
    },
    color: { default: button.destructiveLabel, ':disabled': button.destructiveLabelDisabled },
    boxShadow: {
      default: button.destructiveEdge,
      ':focus-visible': `${RING}, ${button.destructiveEdge}`,
      ':active': 'none',
      ':disabled': button.destructiveEdgeDisabled,
    },
    filter: { default: 'none', ':hover': button.hoverFilter, ':active': button.activeFilter },
    transform: { default: 'none', ':active': PRESS.transform },
  },
  link: {
    height: 'auto',
    paddingInline: 0,
    lineHeight: 'inherit',
    color: colors.accent,
    boxShadow: { default: 'none', ':focus-visible': RING },
    textDecoration: { default: 'none', ':hover': 'underline' },
    textUnderlineOffset: '4px',
  },
  /**
   * A button inside a `ButtonGroup` is a segment of one shape: it keeps its
   * outer corners and squares the ones it shares with a neighbour. Longhands,
   * so they win over the size's `borderRadius` shorthand; the corner a segment
   * keeps is restated because StyleX has no "unset on this condition".
   * Count only marked segments: an open menu inserts focus guards around its
   * trigger, which must not take away the last button's outer corners.
   */
  segmentMini: {
    borderStartStartRadius: {
      default: 0,
      ':nth-child(1 of [data-ui-button-group-item])': button.radiusMini,
    },
    borderEndStartRadius: {
      default: 0,
      ':nth-child(1 of [data-ui-button-group-item])': button.radiusMini,
    },
    borderStartEndRadius: {
      default: 0,
      ':nth-last-child(1 of [data-ui-button-group-item])': button.radiusMini,
    },
    borderEndEndRadius: {
      default: 0,
      ':nth-last-child(1 of [data-ui-button-group-item])': button.radiusMini,
    },
  },
  segmentSmall: {
    borderStartStartRadius: {
      default: 0,
      ':nth-child(1 of [data-ui-button-group-item])': button.radiusSmall,
    },
    borderEndStartRadius: {
      default: 0,
      ':nth-child(1 of [data-ui-button-group-item])': button.radiusSmall,
    },
    borderStartEndRadius: {
      default: 0,
      ':nth-last-child(1 of [data-ui-button-group-item])': button.radiusSmall,
    },
    borderEndEndRadius: {
      default: 0,
      ':nth-last-child(1 of [data-ui-button-group-item])': button.radiusSmall,
    },
  },
  segmentMedium: {
    borderStartStartRadius: {
      default: 0,
      ':nth-child(1 of [data-ui-button-group-item])': button.radiusMedium,
    },
    borderEndStartRadius: {
      default: 0,
      ':nth-child(1 of [data-ui-button-group-item])': button.radiusMedium,
    },
    borderStartEndRadius: {
      default: 0,
      ':nth-last-child(1 of [data-ui-button-group-item])': button.radiusMedium,
    },
    borderEndEndRadius: {
      default: 0,
      ':nth-last-child(1 of [data-ui-button-group-item])': button.radiusMedium,
    },
  },
  segmentPill: {
    borderStartStartRadius: {
      default: 0,
      ':nth-child(1 of [data-ui-button-group-item])': radius.full,
    },
    borderEndStartRadius: {
      default: 0,
      ':nth-child(1 of [data-ui-button-group-item])': radius.full,
    },
    borderStartEndRadius: {
      default: 0,
      ':nth-last-child(1 of [data-ui-button-group-item])': radius.full,
    },
    borderEndEndRadius: {
      default: 0,
      ':nth-last-child(1 of [data-ui-button-group-item])': radius.full,
    },
  },
  /**
   * The segments touch with zero gap so filled buttons never show a canvas-colored
   * slit between halves. Non-first filled segments draw an inset-feeling 1px
   * translucent hairline in `currentColor` (painted over the button's own fill);
   * secondary segments fuse their hairline edges and keep a unified outer border
   * even when one segment is disabled while its dropdown trigger stays enabled.
   */
  group: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'stretch',
    gap: 0,
  },
  segmentBase: {
    position: 'relative',
    zIndex: { default: 0, ':hover': 1, ':is([aria-expanded="true"])': 1, ':focus-visible': 2 },
  },
  segmentInkSeam: {
    // Drop per-segment outer blur shadow (`shadow.inkEdge`) so a dark drop shadow
    // never bleeds horizontally across the seam onto a bright sibling segment
    // (especially white primary buttons in dark mode).
    boxShadow: {
      default: 'none',
      ':focus-visible': RING,
      ':active': 'none',
      ':disabled': 'none',
    },
    borderInlineStartWidth: {
      default: '1px',
      ':nth-child(1 of [data-ui-button-group-item])': 0,
    },
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: 'color-mix(in oklab, currentColor 14%, transparent)',
  },
  segmentSecondary: {
    opacity: { default: 1, ':disabled': 1 },
    color: { default: button.secondaryLabel, ':disabled': colors.tertiaryLabel },
    marginInlineStart: {
      default: '-0.5px',
      ':nth-child(1 of [data-ui-button-group-item])': 0,
    },
  },
  secondaryDestructiveTone: {
    color: {
      default: colors.destructive,
      ':hover': colors.destructive,
      ':disabled': colors.destructive,
    },
    backgroundColor: {
      default: button.secondaryBackground,
      ':hover': DESTRUCTIVE_TONE_HOVER,
      ':disabled': button.secondaryBackgroundDisabled,
    },
  },
  secondaryDestructiveTonePopupTrigger: {
    color: {
      default: colors.destructive,
      ':hover': colors.destructive,
      ':is([aria-expanded="true"])': colors.destructive,
      ':disabled': colors.destructive,
    },
    backgroundColor: {
      default: button.secondaryBackground,
      ':hover': DESTRUCTIVE_TONE_HOVER,
      ':is([aria-expanded="true"])': DESTRUCTIVE_TONE_HOVER,
      ':disabled': button.secondaryBackgroundDisabled,
    },
  },
  ghostDestructiveTone: {
    color: { default: colors.destructive, ':hover': colors.destructive },
    backgroundColor: { default: 'transparent', ':hover': DESTRUCTIVE_TONE_HOVER },
  },
  ghostDestructiveTonePopupTrigger: {
    color: {
      default: colors.destructive,
      ':hover': colors.destructive,
      ':is([aria-expanded="true"])': colors.destructive,
    },
    backgroundColor: {
      default: 'transparent',
      ':hover': DESTRUCTIVE_TONE_HOVER,
      ':is([aria-expanded="true"])': DESTRUCTIVE_TONE_HOVER,
    },
  },
  linkDestructiveTone: {
    color: {
      default: colors.destructive,
      ':hover': colors.destructive,
      ':is([aria-expanded="true"])': colors.destructive,
    },
  },
  /**
   * Anchored popup triggers stay visually steady on press (dropping sheen and
   * raised shadow on `:active` flashes the button right as the popup opens or
   * closes) and hold their active hover appearance while `aria-expanded="true"`
   * so moving the pointer into the open menu or popover does not turn the
   * trigger off. Scoping to `aria-expanded="true"` (rather than `data-popup-open`)
   * keeps a sibling `Tooltip.Trigger` from lighting up a closed menu button.
   * Restate sibling conditions because StyleX replaces per property.
   */
  primaryPopupTrigger: {
    backgroundColor: {
      default: button.primaryBackground,
      ':hover': PRIMARY_HOVER,
      ':is([aria-expanded="true"])': PRIMARY_HOVER,
      ':disabled': button.primaryBackgroundDisabled,
    },
    backgroundImage: {
      default: button.primarySheen,
      ':disabled': button.primarySheenDisabled,
    },
    boxShadow: {
      default: button.primaryEdge,
      ':focus-visible': `${RING}, ${button.primaryEdge}`,
      ':disabled': button.primaryEdgeDisabled,
    },
    filter: {
      default: 'none',
      ':hover': button.hoverFilter,
      ':is([aria-expanded="true"])': button.hoverFilter,
    },
    transform: 'none',
  },
  secondaryPopupTrigger: {
    backgroundColor: {
      default: button.secondaryBackground,
      ':hover': SECONDARY_HOVER,
      ':is([aria-expanded="true"])': SECONDARY_HOVER,
      ':disabled': button.secondaryBackgroundDisabled,
    },
    backgroundImage: {
      default: button.secondarySheen,
      ':disabled': button.secondarySheenDisabled,
    },
    boxShadow: {
      default: button.secondaryShadow,
      ':focus-visible': `${RING}, ${button.secondaryShadow}`,
      ':disabled': button.secondaryShadowDisabled,
    },
    filter: {
      default: 'none',
      ':hover': button.hoverFilter,
      ':is([aria-expanded="true"])': button.hoverFilter,
    },
    transform: 'none',
  },
  ghostPopupTrigger: {
    backgroundColor: {
      default: 'transparent',
      ':hover': button.ghostHover,
      ':is([aria-expanded="true"])': button.ghostHover,
    },
    color: {
      default: button.ghostLabel,
      ':hover': colors.label,
      ':is([aria-expanded="true"])': colors.label,
    },
  },
  solidPopupTrigger: {
    backgroundColor: {
      default: button.primaryBackground,
      '@media (hover: hover)': {
        default: null,
        ':hover': SOLID_HOVER,
      },
      ':is([aria-expanded="true"])': SOLID_HOVER,
      ':disabled': button.primaryBackgroundDisabled,
    },
    backgroundImage: {
      default: button.solidSheen,
      ':disabled': button.solidSheenDisabled,
    },
    filter: {
      default: 'none',
      ':hover': button.hoverFilter,
      ':is([aria-expanded="true"])': button.hoverFilter,
    },
  },
  destructivePopupTrigger: {
    backgroundColor: {
      default: button.destructiveBackground,
      ':hover': DESTRUCTIVE_HOVER,
      ':is([aria-expanded="true"])': DESTRUCTIVE_HOVER,
      ':disabled': button.destructiveBackgroundDisabled,
    },
    backgroundImage: {
      default: button.destructiveSheen,
      ':disabled': button.destructiveSheenDisabled,
    },
    boxShadow: {
      default: button.destructiveEdge,
      ':focus-visible': `${RING}, ${button.destructiveEdge}`,
      ':disabled': button.destructiveEdgeDisabled,
    },
    filter: {
      default: 'none',
      ':hover': button.hoverFilter,
      ':is([aria-expanded="true"])': button.hoverFilter,
    },
    transform: 'none',
  },
  linkPopupTrigger: {
    textDecoration: {
      default: 'none',
      ':hover': 'underline',
      ':is([aria-expanded="true"])': 'underline',
    },
  },
});

const popupTriggerStyles = {
  primary: styles.primaryPopupTrigger,
  secondary: styles.secondaryPopupTrigger,
  ghost: styles.ghostPopupTrigger,
  solid: styles.solidPopupTrigger,
  destructive: styles.destructivePopupTrigger,
  link: styles.linkPopupTrigger,
} satisfies Record<ButtonVariant, stylex.StyleXStyles>;

const destructiveToneStyles = {
  secondary: styles.secondaryDestructiveTone,
  ghost: styles.ghostDestructiveTone,
  link: styles.linkDestructiveTone,
} as const;

const destructiveTonePopupTriggerStyles = {
  secondary: styles.secondaryDestructiveTonePopupTrigger,
  ghost: styles.ghostDestructiveTonePopupTrigger,
  link: styles.linkDestructiveTone,
} as const;

const sizeStyles = {
  mini: styles.mini,
  small: styles.small,
  medium: styles.medium,
  large: styles.large,
};

const dyn = stylex.create({
  width: (width: string | number) => ({ width }),
  height: (height: string | number) => ({ height }),
});

const segmentStyles = {
  mini: styles.segmentMini,
  small: styles.segmentSmall,
  medium: styles.segmentMedium,
  large: styles.segmentMedium,
};

/** Whether the button is a segment of a `ButtonGroup`. */
const ButtonGroupContext = createContext(false);

const iconStyles = {
  mini: styles.iconMini,
  small: styles.iconSmall,
  medium: styles.iconMedium,
  large: styles.iconLarge,
};

export const Button = forwardRef<HTMLElement, ButtonProps>(function Button(
  {
    variant = 'primary',
    size = 'medium',
    tone = 'neutral',
    shape = 'default',
    icon = false,
    width,
    height,
    fontSize,
    lineHeight,
    fontWeight,
    labelColor,
    'data-popup-trigger': popupTrigger,
    xstyle,
    className,
    children,
    ...rest
  },
  ref
) {
  const segment = useContext(ButtonGroupContext);
  const isPopupTrigger = popupTrigger != null && popupTrigger !== false;
  const sx = stylex.props(
    styles.base,
    sizeStyles[size],
    icon && iconStyles[size],
    shape === 'pill' && styles.pill,
    segment && styles.segmentBase,
    segment && (shape === 'pill' ? styles.segmentPill : segmentStyles[size]),
    styles[variant],
    isPopupTrigger && popupTriggerStyles[variant],
    segment &&
      (variant === 'primary' || variant === 'solid' || variant === 'destructive') &&
      styles.segmentInkSeam,
    segment && variant === 'secondary' && styles.segmentSecondary,
    tone === 'destructive' &&
      (variant === 'secondary' || variant === 'ghost' || variant === 'link') &&
      (isPopupTrigger
        ? destructiveTonePopupTriggerStyles[variant]
        : destructiveToneStyles[variant]),
    width != null && dyn.width(width),
    height != null && dyn.height(height),
    xstyle
  );
  // CSS-wide keywords, including var() fallbacks, must reach the actual field:
  // routing them through a custom property changes their inheritance semantics.
  const labelStyle =
    fontSize == null && lineHeight == null && labelColor == null && fontWeight == null
      ? sx.style
      : {
          ...sx.style,
          ...(fontSize != null && { fontSize }),
          ...(lineHeight != null && { lineHeight }),
          ...(labelColor != null && { color: labelColor }),
          ...(fontWeight != null && { fontWeight }),
        };
  const glyph = stylex.props(styles.glyph);
  return (
    <BaseButton
      ref={ref}
      data-variant={variant}
      data-size={size}
      {...rest}
      data-popup-trigger={
        isPopupTrigger ? (typeof popupTrigger === 'string' ? popupTrigger : '') : undefined
      }
      data-ui-button-group-item={segment ? '' : undefined}
      className={className ? `${sx.className} ${className}` : sx.className}
      style={
        xstyle
          ? (state) => ({
              ...labelStyle,
              ...(typeof rest.style === 'function' ? rest.style(state) : rest.style),
            })
          : labelStyle
      }
    >
      {icon ? (
        <span className={glyph.className} style={glyph.style}>
          {children}
        </span>
      ) : (
        children
      )}
    </BaseButton>
  );
});

export interface ButtonGroupProps extends Omit<ComponentProps<'div'>, 'className'> {
  className?: string;
}

/**
 * Buttons that are one control: a command and its options (a split button),
 * or a short run of peers. Its buttons are segments of one shape — outer
 * corners kept, shared corners squared, a hairline seam between them — so a
 * split action reads as one thing rather than two buttons that happen to be
 * adjacent. Give every segment the same variant and size; the group draws
 * nothing of its own.
 *
 * A segment must be a direct child, which a Base UI trigger rendered as a
 * Button is (`<Menu.Trigger render={<Button … />} />`). Only marked segments
 * count when assigning outer corners, so menu focus guards are ignored.
 */
export const ButtonGroup = forwardRef<HTMLDivElement, ButtonGroupProps>(function ButtonGroup(
  { className, children, ...rest },
  ref
) {
  const sx = stylex.props(styles.group);
  return (
    <div
      ref={ref}
      role="group"
      {...rest}
      className={className ? `${sx.className} ${className}` : sx.className}
      style={sx.style}
    >
      <ButtonGroupContext.Provider value>{children}</ButtonGroupContext.Provider>
    </div>
  );
});
