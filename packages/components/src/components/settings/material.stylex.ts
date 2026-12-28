import * as stylex from '@stylexjs/stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';

const INSET_RULE = `linear-gradient(to right, color-mix(in oklab, transparent, ${colors.label} 5.5%), color-mix(in oklab, transparent, ${colors.label} 5.5%))`;

/**
 * How a settings group is drawn. By default a group is a card: the raised fill
 * with the card rung's hairline and contact shadow, subtle inset hairlines
 * guiding wide rows from label to control, and its heading inset to the rows'
 * copy — the grouped list the mobile settings screens and dialogs keep.
 *
 * The desktop settings pane and the project window take `settingsFlat`: a group
 * is a prominent heading and regular-weight rows on the page itself, with no
 * box and no rule between sections or rows. Wide section gaps (28px) paired
 * with tight heading-to-first-row spacing (8px via the row's top padding)
 * establish hierarchy through proximity alone.
 */
export const settingsMaterial = stylex.defineVars({
  groupFill: colors.raisedBackground,
  groupShadow: shadow.card,
  groupRadius: radius.large,
  /** How far a group's rows reach past the column, so their copy meets the headings. */
  groupBleed: '0px',
  /** Inset hairline between wide rows inside a card (`none` on flat pages). */
  rowRule: INSET_RULE,
  /** A pressable row's corners, for the fill under the pointer. */
  rowRadius: '0px',
  /** A heading's inset from the group's edge. */
  headingInset: space[4],
  /** The space between a page's blocks. */
  pageGap: space[6],
  /** The space between a section's header and its rows. */
  sectionGap: space[2],
  /**
   * Optional rule above a section and extra top breathing room before a
   * headless, titled, or boxed section.
   */
  sectionRule: 'none',
  sectionRuleGap: '0px',
  sectionTitledGap: '0px',
  sectionBoxedGap: '0px',
  /** A group that destroys something, drawn on its edge. */
  dangerShadow: `0 0 0 0.5px color-mix(in oklab, ${colors.destructive} 45%, transparent), ${shadow.card}`,
});

/**
 * A collection inside a flat page — a group whose rows are records a person
 * manages (repositories, servers, machines) rather than questions about one
 * preference — keeps its card: the box says "this set", while whisper-quiet
 * inset hairlines (16px horizontal inset, 5.5% ink) guide the eye across wide
 * rows from title to trailing switch or action. Applied to the group itself,
 * so its heading stays on the page's edge.
 */
export const settingsBoxed = stylex.createTheme(settingsMaterial, {
  groupFill: colors.raisedBackground,
  groupShadow: shadow.card,
  groupRadius: radius.large,
  groupBleed: '0px',
  rowRule: INSET_RULE,
  rowRadius: '0px',
  headingInset: space[4],
  pageGap: space[6],
  sectionGap: space[2],
  sectionRule: 'none',
  sectionRuleGap: '0px',
  sectionTitledGap: '0px',
  sectionBoxedGap: '0px',
  dangerShadow: `0 0 0 0.5px color-mix(in oklab, ${colors.destructive} 45%, transparent), ${shadow.card}`,
});

export const settingsFlat = stylex.createTheme(settingsMaterial, {
  groupFill: 'transparent',
  groupShadow: 'none',
  groupRadius: radius.medium,
  groupBleed: space[4],
  rowRule: 'none',
  rowRadius: radius.medium,
  headingInset: '0px',
  pageGap: '28px',
  sectionGap: '0px',
  sectionRule: 'none',
  sectionRuleGap: '0px',
  sectionTitledGap: '0px',
  sectionBoxedGap: '0px',
  dangerShadow: 'none',
});
