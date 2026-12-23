import * as stylex from '@stylexjs/stylex';
import { colors, shadow, sheen } from '../tokens/colors.stylex';
import { control, focus, radius, text } from '../tokens/scales.stylex';

/**
 * Paint tokens read documented `--lody-paint-*` root custom properties. Disabled
 * paints fall back to the enabled paint, keeping opacity-only disabled unless a
 * theme supplies a disabled finish; solid's edge is an invisible shadow so a
 * focus ring composes with it as a box-shadow list.
 */
export const button = stylex.defineVars({
  heightMini: '24px',
  heightSmall: control.small,
  heightMedium: control.medium,
  heightLarge: control.large,
  paddingXMini: '8px',
  paddingXSmall: '10px',
  paddingXMedium: '12px',
  paddingXLarge: '14px',
  radiusMini: 'var(--lody-geometry-button-radius-mini, 6px)',
  radiusSmall: `var(--lody-geometry-button-radius-small, ${radius.small})`,
  radiusMedium: `var(--lody-geometry-button-radius-medium, ${radius.medium})`,
  // The 28 / 32 / 36 ladder is one control step, so one token carries it: a
  // per-size token whose values happen to match is an invitation to drift.
  // `mini` is not on that ladder, so it keeps its own.
  textMini: text.footnoteSize,
  text: text.subheadlineSize,
  gap: '6px',
  // What an icon-only button holds. The button is square at the size's height
  // and the glyph inside it is not: 16 is the size every other holder in this
  // package gives a glyph — a menu row's leading box, a Select's chevron, a
  // message's mark — so an icon button is the same mark in a pressable box.
  iconSize: '16px',
  primaryBackground: `var(--lody-paint-button-primary-background, ${colors.label})`,
  primaryLabel: `var(--lody-paint-button-primary-label, ${colors.background})`,
  primaryEdge: `var(--lody-paint-button-primary-edge, ${shadow.inkEdge})`,
  primarySheen: `var(--lody-paint-button-primary-sheen, ${sheen.ink})`,
  primarySheenActive: 'var(--lody-paint-button-primary-sheen-active, none)',
  primaryBackgroundDisabled: `var(
    --lody-paint-button-primary-background-disabled,
    var(--lody-paint-button-primary-background, ${colors.label})
  )`,
  primaryLabelDisabled: `var(
    --lody-paint-button-primary-label-disabled,
    var(--lody-paint-button-primary-label, ${colors.background})
  )`,
  primaryEdgeDisabled: `var(
    --lody-paint-button-primary-edge-disabled,
    var(--lody-paint-button-primary-edge, ${shadow.inkEdge})
  )`,
  primarySheenDisabled: `var(
    --lody-paint-button-primary-sheen-disabled,
    var(--lody-paint-button-primary-sheen, ${sheen.ink})
  )`,
  secondaryBackground: `var(--lody-paint-button-secondary-background, ${colors.raisedBackground})`,
  secondaryLabel: `var(--lody-paint-button-secondary-label, ${colors.label})`,
  secondaryShadow: `var(--lody-paint-button-secondary-shadow, ${shadow.raised})`,
  secondarySheen: `var(--lody-paint-button-secondary-sheen, ${sheen.raised})`,
  secondarySheenActive: 'var(--lody-paint-button-secondary-sheen-active, none)',
  secondaryBackgroundDisabled: `var(
    --lody-paint-button-secondary-background-disabled,
    var(--lody-paint-button-secondary-background, ${colors.raisedBackground})
  )`,
  secondaryLabelDisabled: `var(
    --lody-paint-button-secondary-label-disabled,
    var(--lody-paint-button-secondary-label, ${colors.label})
  )`,
  secondaryShadowDisabled: `var(
    --lody-paint-button-secondary-shadow-disabled,
    var(--lody-paint-button-secondary-shadow, ${shadow.raised})
  )`,
  secondarySheenDisabled: `var(
    --lody-paint-button-secondary-sheen-disabled,
    var(--lody-paint-button-secondary-sheen, ${sheen.raised})
  )`,
  solidSheen: 'var(--lody-paint-button-solid-sheen, none)',
  solidSheenActive: 'var(--lody-paint-button-solid-sheen-active, none)',
  solidEdge: 'var(--lody-paint-button-solid-edge, 0 0 0 0 transparent)',
  solidSheenDisabled:
    'var(--lody-paint-button-solid-sheen-disabled, var(--lody-paint-button-solid-sheen, none))',
  destructiveBackground: `var(--lody-paint-button-destructive-background, ${colors.destructive})`,
  destructiveLabel: `var(--lody-paint-button-destructive-label, ${colors.onDestructive})`,
  destructiveEdge: `var(--lody-paint-button-destructive-edge, ${shadow.inkEdge})`,
  destructiveSheen: `var(--lody-paint-button-destructive-sheen, ${sheen.ink})`,
  destructiveSheenActive: 'var(--lody-paint-button-destructive-sheen-active, none)',
  destructiveBackgroundDisabled: `var(
    --lody-paint-button-destructive-background-disabled,
    var(--lody-paint-button-destructive-background, ${colors.destructive})
  )`,
  destructiveLabelDisabled: `var(
    --lody-paint-button-destructive-label-disabled,
    var(--lody-paint-button-destructive-label, ${colors.onDestructive})
  )`,
  destructiveEdgeDisabled: `var(
    --lody-paint-button-destructive-edge-disabled,
    var(--lody-paint-button-destructive-edge, ${shadow.inkEdge})
  )`,
  destructiveSheenDisabled: `var(
    --lody-paint-button-destructive-sheen-disabled,
    var(--lody-paint-button-destructive-sheen, ${sheen.ink})
  )`,
  hoverFilter: 'var(--lody-paint-button-hover-filter, none)',
  activeFilter: 'var(--lody-paint-button-active-filter, none)',
  pressedEdge: `color-mix(in oklab, ${colors.label} 14%, transparent)`,
  ghostLabel: colors.secondaryLabel,
  ghostHover: colors.hoverFill,
  ring: colors.accent,
  ringWidth: focus.ringWidth,
});

/**
 * Re-declares the colour-valued tokens on the element carrying a forced
 * palette; see the note above for why a group declared only at the document
 * root keeps the root palette inside a themed subtree.
 */
export const buttonPaletteTheme = stylex.createTheme(button, {
  primaryBackground: `var(--lody-paint-button-primary-background, ${colors.label})`,
  primaryLabel: `var(--lody-paint-button-primary-label, ${colors.background})`,
  primaryEdge: `var(--lody-paint-button-primary-edge, ${shadow.inkEdge})`,
  primarySheen: `var(--lody-paint-button-primary-sheen, ${sheen.ink})`,
  primaryBackgroundDisabled: `var(
    --lody-paint-button-primary-background-disabled,
    var(--lody-paint-button-primary-background, ${colors.label})
  )`,
  primaryLabelDisabled: `var(
    --lody-paint-button-primary-label-disabled,
    var(--lody-paint-button-primary-label, ${colors.background})
  )`,
  primaryEdgeDisabled: `var(
    --lody-paint-button-primary-edge-disabled,
    var(--lody-paint-button-primary-edge, ${shadow.inkEdge})
  )`,
  primarySheenDisabled: `var(
    --lody-paint-button-primary-sheen-disabled,
    var(--lody-paint-button-primary-sheen, ${sheen.ink})
  )`,
  secondaryBackground: `var(--lody-paint-button-secondary-background, ${colors.raisedBackground})`,
  secondaryLabel: `var(--lody-paint-button-secondary-label, ${colors.label})`,
  secondaryShadow: `var(--lody-paint-button-secondary-shadow, ${shadow.raised})`,
  secondarySheen: `var(--lody-paint-button-secondary-sheen, ${sheen.raised})`,
  secondaryBackgroundDisabled: `var(
    --lody-paint-button-secondary-background-disabled,
    var(--lody-paint-button-secondary-background, ${colors.raisedBackground})
  )`,
  secondaryLabelDisabled: `var(
    --lody-paint-button-secondary-label-disabled,
    var(--lody-paint-button-secondary-label, ${colors.label})
  )`,
  secondaryShadowDisabled: `var(
    --lody-paint-button-secondary-shadow-disabled,
    var(--lody-paint-button-secondary-shadow, ${shadow.raised})
  )`,
  secondarySheenDisabled: `var(
    --lody-paint-button-secondary-sheen-disabled,
    var(--lody-paint-button-secondary-sheen, ${sheen.raised})
  )`,
  destructiveBackground: `var(--lody-paint-button-destructive-background, ${colors.destructive})`,
  destructiveLabel: `var(--lody-paint-button-destructive-label, ${colors.onDestructive})`,
  destructiveEdge: `var(--lody-paint-button-destructive-edge, ${shadow.inkEdge})`,
  destructiveSheen: `var(--lody-paint-button-destructive-sheen, ${sheen.ink})`,
  destructiveBackgroundDisabled: `var(
    --lody-paint-button-destructive-background-disabled,
    var(--lody-paint-button-destructive-background, ${colors.destructive})
  )`,
  destructiveLabelDisabled: `var(
    --lody-paint-button-destructive-label-disabled,
    var(--lody-paint-button-destructive-label, ${colors.onDestructive})
  )`,
  destructiveEdgeDisabled: `var(
    --lody-paint-button-destructive-edge-disabled,
    var(--lody-paint-button-destructive-edge, ${shadow.inkEdge})
  )`,
  destructiveSheenDisabled: `var(
    --lody-paint-button-destructive-sheen-disabled,
    var(--lody-paint-button-destructive-sheen, ${sheen.ink})
  )`,
  pressedEdge: `color-mix(in oklab, ${colors.label} 14%, transparent)`,
  ghostLabel: colors.secondaryLabel,
  ghostHover: colors.hoverFill,
  ring: colors.accent,
});
