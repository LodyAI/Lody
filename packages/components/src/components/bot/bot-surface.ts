import * as stylex from '@stylexjs/stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { themeColors } from '../../style/theme-colors.stylex';

/**
 * Shared translucent tints and StyleX surface utilities for `bot/` views.
 *
 * StyleX only resolves imported raw tokens from `*.stylex.ts` files inside
 * `stylex.create`, so callers compose `botSurface.*` via `stylex.props(...)`
 * rather than referencing the string constants inside another file's
 * `stylex.create`.
 */
export const BOT_ACCENT_SOFT = `color-mix(in oklab, transparent, ${colors.accent} 12%)`;
export const BOT_ACCENT_BORDER = `color-mix(in oklab, transparent, ${colors.accent} 40%)`;
export const BOT_WARNING_SOFT = `color-mix(in oklab, transparent, ${colors.warning} 12%)`;
export const BOT_WARNING_BORDER = `color-mix(in oklab, transparent, ${colors.warning} 42%)`;
export const BOT_WARNING_RING = `color-mix(in oklab, transparent, ${colors.warning} 22%)`;
export const BOT_SUCCESS_SOFT = `color-mix(in oklab, transparent, ${colors.success} 14%)`;
export const BOT_DANGER_SOFT = `color-mix(in oklab, transparent, ${colors.destructive} 12%)`;
export const BOT_SUBTLE_FILL = `color-mix(in oklab, transparent, ${colors.label} 4%)`;
export const BOT_SUBTLE_HOVER = `color-mix(in oklab, transparent, ${colors.label} 6.5%)`;
export const BOT_ACTIVE_FILL = `color-mix(in oklab, transparent, ${colors.label} 9%)`;
export const BOT_CARD_HOVER = `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.label} 2.5%)`;

// Opaque tints over elevatedBackground keep overlapping PR avatar circles from bleeding through.
export const BOT_OPEN_ELEVATED_SOFT = `color-mix(in oklab, ${colors.elevatedBackground}, ${themeColors.githubOpen} 16%)`;
export const BOT_MERGED_ELEVATED_SOFT = `color-mix(in oklab, ${colors.elevatedBackground}, ${themeColors.githubMerged} 16%)`;
export const BOT_WARNING_ELEVATED_SOFT = `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.warning} 18%)`;
export const BOT_DANGER_ELEVATED_SOFT = `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.destructive} 16%)`;

export const botSurface = stylex.create({
  toneAccent: {
    backgroundColor: BOT_ACCENT_SOFT,
    color: colors.accent,
  },
  toneWarning: {
    backgroundColor: BOT_WARNING_SOFT,
    color: colors.warning,
  },
  toneSuccess: {
    backgroundColor: BOT_SUCCESS_SOFT,
    color: colors.success,
  },
  toneDanger: {
    backgroundColor: BOT_DANGER_SOFT,
    color: colors.destructive,
  },
  toneMuted: {
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
  },
  accentFill: {
    backgroundColor: BOT_ACCENT_SOFT,
  },
  accentFillSolid: {
    backgroundColor: { default: BOT_ACCENT_SOFT, ':hover': BOT_ACCENT_SOFT },
  },
  warningFill: {
    backgroundColor: BOT_WARNING_SOFT,
  },
  dangerFill: {
    backgroundColor: BOT_DANGER_SOFT,
  },
  borderAccent: {
    borderColor: BOT_ACCENT_BORDER,
  },
  borderWarning: {
    borderColor: BOT_WARNING_BORDER,
  },
  subtleFill: {
    backgroundColor: BOT_SUBTLE_FILL,
  },
  subtleHover: {
    backgroundColor: { default: 'transparent', ':hover': BOT_SUBTLE_HOVER },
  },
  subtleFillHover: {
    backgroundColor: { default: BOT_SUBTLE_FILL, ':hover': BOT_SUBTLE_HOVER },
  },
  activeFill: {
    backgroundColor: { default: BOT_ACTIVE_FILL, ':hover': BOT_ACTIVE_FILL },
  },
  accentDashedHover: {
    borderColor: { default: colors.separator, ':hover': BOT_ACCENT_BORDER },
    backgroundColor: { default: 'transparent', ':hover': BOT_ACCENT_SOFT },
  },
  elevatedHover: {
    backgroundColor: { default: colors.elevatedBackground, ':hover': BOT_CARD_HOVER },
  },
  cardNeedsYouRing: {
    boxShadow: `0 0 0 1px ${BOT_WARNING_RING}, ${shadow.card}`,
  },
  prAvatarOpen: {
    backgroundColor: BOT_OPEN_ELEVATED_SOFT,
  },
  prAvatarMerged: {
    backgroundColor: BOT_MERGED_ELEVATED_SOFT,
  },
  prAvatarWarning: {
    backgroundColor: BOT_WARNING_ELEVATED_SOFT,
  },
  prAvatarDanger: {
    backgroundColor: BOT_DANGER_ELEVATED_SOFT,
  },
});
