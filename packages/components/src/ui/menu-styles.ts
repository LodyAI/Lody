import * as stylex from '@stylexjs/stylex';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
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
 * The parts the product menu adds to `@lody/ui`'s `Menu`, in its tokens: a loose
 * section heading, a line between sections outside a `Menu.Group`, and the search
 * field some menus carry. The surface and the rows are the package's own.
 */
export const menuStyles = stylex.create({
  /**
   * A heading over the rows under it: the popup's group label, in sentence case
   * rather than the package's caps — a shouted "RECENTLY USED" reads as chrome
   * from a different decade, and positive tracking only loosens lowercase.
   */
  groupLabel: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    minHeight: control.small,
    paddingInline: space[2],
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    userSelect: 'none',
  },
  /** The one place a line is allowed: between rows. */
  separator: {
    height: '1px',
    flexShrink: 0,
    marginBlock: '2px',
    backgroundColor: colors.separator,
  },
  /**
   * The search field: one row tall at a row's radius, using the flat inset
   * field well and focus ring so focus stays inside the field box instead of
   * bleeding past the popup inset or colliding with an outer lip.
   */
  searchShell: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
    height: control.small,
    marginBottom: space[1],
    paddingInline: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.round,
    backgroundColor: field.background,
    backgroundImage: field.fillImage,
    boxShadow: {
      default: field.well,
      ':focus-within': `inset 0 0 0 ${field.ringWidth} ${field.ring}`,
    },
    color: field.icon,
    cursor: 'text',
    transitionProperty: 'box-shadow, opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  searchGlyph: { display: 'block', flexShrink: 0, width: '14px', height: '14px' },
  /** Bare: the shell around it is the well. */
  searchInput: {
    flexGrow: 1,
    minWidth: 0,
    height: '100%',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    boxShadow: { default: 'none', ':focus': 'none', ':focus-visible': 'none' },
    outlineStyle: 'none',
    color: field.value,
    fontFamily: 'inherit',
    fontSize: field.text,
    fontWeight: 500,
    letterSpacing: text.controlTracking,
    '::placeholder': { color: field.placeholder, opacity: 1 },
  },
});

/** `menuStyles.groupLabel` as a class, for a heading outside the product `Menu`. */
export const menuGroupLabelClassName = stylex.props(menuStyles.groupLabel).className ?? '';

/** `menuStyles.separator` as a class, for a line outside the product `Menu`. */
export const menuSeparatorClassName = stylex.props(menuStyles.separator).className ?? '';
