import * as stylex from '@stylexjs/stylex';
import { colors, shadow, sheen } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, text } from '@lody/ui/tokens/scales.stylex';
import { themeColors } from '../style/theme-colors.stylex';
import { themeRadius, themeSpace } from '../style/theme-scale.stylex';

/* The sidebar filter's row grammar, shared by the filter menu and the owner
   list it opens so both read as one menu. */

const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

export const filterOptionTypography = stylex.create({
  option: { fontSize: text.subheadlineSize, lineHeight: text.subheadlineLeading },
});

export const filterOptionStyles = stylex.create({
  /** A menu option: the row a person picks an option from. */
  option: {
    display: 'flex',
    minHeight: themeSpace[7],
    width: '100%',
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[2],
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[2],
    paddingBlock: themeSpace[1],
    textAlign: 'left',
    backgroundColor: {
      default: 'transparent',
      ':hover': {
        default: 'hsl(var(--foreground) / 0.05)',
        [DARK_SCOPE]: {
          '@media (hover: hover)': {
            default: 'hsl(var(--foreground) / 0.1)',
          },
        },
      },
      ':focus-visible': {
        default: 'hsl(var(--foreground) / 0.05)',
        [DARK_SCOPE]: 'hsl(var(--foreground) / 0.1)',
      },
    },
    color: {
      default: themeColors.popoverForeground,
      ':hover': themeColors.foreground,
      ':focus-visible': themeColors.foreground,
    },
  },
  optionIcon: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: themeColors.mutedForeground,
  },
  optionSpacer: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
  },
  optionLabel: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});

/* Tactile raised active filter chips in one row. */
export const filterChipStyles = stylex.create({
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
    minWidth: 0,
    marginInline: themeSpace[2],
    marginBottom: themeSpace[1.5],
  },
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    minWidth: 0,
    maxWidth: '100%',
    flexGrow: 0,
    flexShrink: 1,
    height: '26px',
    paddingInlineEnd: '3px',
    borderWidth: 0,
    borderRadius: themeRadius.md,
    cornerShape: corner.round,
    backgroundColor: {
      default: `color-mix(in oklab, ${themeColors.sidebar}, ${themeColors.sidebarForeground} 3%)`,
      ':hover': `color-mix(in oklab, ${themeColors.sidebar}, ${themeColors.sidebarForeground} 6%)`,
    },
    backgroundImage: sheen.raised,
    boxShadow: shadow.raised,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    transitionProperty: 'background-color, box-shadow, transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  chipCompact: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
  },
  trigger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    height: '100%',
    paddingInlineStart: themeSpace[2],
    paddingInlineEnd: themeSpace[1],
    borderWidth: 0,
    borderRadius: themeRadius.md,
    backgroundColor: 'transparent',
    color: themeColors.sidebarForeground,
    cursor: 'pointer',
    textAlign: 'left',
    transform: { default: 'none', ':active': 'translateY(1px)' },
    transitionProperty: 'transform, color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  icon: {
    width: '13px',
    height: '13px',
    flexShrink: 0,
    color: themeColors.statusInfo,
  },
  names: {
    minWidth: 0,
    flexShrink: 1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
    color: themeColors.sidebarForeground,
  },
  extra: {
    flexShrink: 0,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.statusInfo,
  },
  clear: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '20px',
    height: '20px',
    padding: 0,
    borderWidth: 0,
    borderRadius: '4px',
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
      ':focus-visible': colors.hoverFill,
    },
    color: {
      default: colors.tertiaryLabel,
      ':hover': colors.label,
      ':focus-visible': colors.label,
    },
    cursor: 'pointer',
    transitionProperty: 'background-color, color, transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
    transform: { default: 'none', ':active': 'translateY(1px)' },
  },
  clearIcon: {
    width: '11px',
    height: '11px',
    flexShrink: 0,
  },
});

export const filterTooltipStyles = stylex.create({
  content: {
    paddingBlock: '7px',
    paddingInline: '10px',
    minWidth: '188px',
    maxWidth: '252px',
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: '5px',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[2],
    fontSize: 'calc(var(--ui-font-size, 14px) * 11 / 14)',
    lineHeight: 1.3,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  count: {
    flexShrink: 0,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
  },
  item: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    minWidth: 0,
    fontSize: text.footnoteSize,
    lineHeight: 1.35,
    fontWeight: 500,
    color: colors.label,
  },
  itemName: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  more: {
    fontSize: 'calc(var(--ui-font-size, 14px) * 11 / 14)',
    lineHeight: 1.3,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  hint: {
    fontSize: 'calc(var(--ui-font-size, 14px) * 11 / 14)',
    lineHeight: 1.3,
    fontWeight: 400,
    color: colors.tertiaryLabel,
    paddingTop: '1px',
  },
});
