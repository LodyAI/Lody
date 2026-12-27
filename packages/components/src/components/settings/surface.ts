import { colors } from '@lody/ui/tokens/colors.stylex';
import {
  control,
  corner,
  duration,
  ease,
  focus,
  radius,
  space,
  text,
} from '@lody/ui/tokens/scales.stylex';
import * as stylex from '@stylexjs/stylex';
import { settingsMaterial as material } from './material.stylex';
import { settingsType as type } from './type.stylex';

/**
 * The materials every settings surface shares, in `@lody/ui`'s own tokens: a
 * settings card is the card rung, a row is a line of it, a form is one surface
 * whose groups are set apart by space. It lives here, as `@lody/ui` keeps a
 * family's shared look in its `surface.ts`, so the section, the catalog lists,
 * the editors and their dialogs cannot each grow their own card.
 *
 * Text roles use the shared document scale, never a parent-relative size.
 */

/** Wider than this, a row lays its label and control side by side. */
const WIDE = '@media (min-width: 640px)';

export const settingsSurface = stylex.create({
  /**
   * A titled group: the heading, then its rows. How the group is drawn — a
   * card, or rows on the page set apart by space — is `settingsMaterial`'s.
   */
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: material.sectionGap,
    minWidth: 0,
    paddingTop: { default: material.sectionRuleGap, ':first-child': 0 },
    boxShadow: { default: material.sectionRule, ':first-child': 'none' },
    fontSize: text.bodySize,
  },
  /** A section led by its heading: the heading has no padding of its own to lend. */
  sectionTitled: { paddingTop: { default: material.sectionTitledGap, ':first-child': 0 } },
  /** A boxed collection keeps 8px between its heading and the elevated card edge. */
  sectionBoxed: {
    gap: space[2],
    paddingTop: { default: material.sectionBoxedGap, ':first-child': 0 },
    boxShadow: 'none',
  },
  /**
   * A group's name, above its rows: on a flat page it starts where the title
   * and the rows' copy do; over a card it is inset to the rows' copy.
   */
  sectionHeader: {
    display: 'flex',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: material.headingInset,
  },
  /** Extra breathing room under a header that carries a description so it never crowds the first row. */
  sectionHeaderWithDescription: {
    paddingBottom: space[1.5],
  },
  sectionHeading: { flexGrow: 1, minWidth: 0, lineHeight: type.leading },
  sectionTitle: {
    margin: 0,
    fontSize: text.headlineSize,
    fontWeight: type.titleWeight,
    lineHeight: text.headlineLeading,
    letterSpacing: text.headingTracking,
    textWrap: 'balance',
    color: colors.label,
  },
  /** A group that destroys something — leave, transfer, delete — says so in its name. */
  sectionTitleDanger: { color: colors.destructive },
  sectionDescription: {
    margin: 0,
    marginTop: '3px',
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    textWrap: 'pretty',
    color: colors.secondaryLabel,
  },
  sectionAside: {
    minWidth: 0,
    flexShrink: 1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    textAlign: 'end',
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  sectionAsideUnclipped: { overflow: 'visible' },
  sectionActions: { display: 'flex', flexShrink: 0, alignItems: 'center', gap: space[1.5] },

  /**
   * The page a settings group stands on: the panel's own fill. The page is one
   * plane and its groups are flat on it (`settingsFlat`), so it needs no step
   * of its own.
   */
  canvas: { backgroundColor: colors.elevatedBackground },
  /**
   * The master side of a master/detail split — the settings nav: a step below
   * the page in either palette. The step in fill is the split; a line down the
   * panel would be a second edge doing the same job.
   */
  nav: { backgroundColor: `color-mix(in oklab, ${colors.background}, black 3.5%)` },
  /**
   * A group's rows. On a flat page they bleed past the column by their own
   * inset, so their copy meets the headings and the pointer's fill has room.
   */
  card: {
    boxSizing: 'border-box',
    minWidth: 0,
    overflow: 'hidden',
    marginInline: `calc(-1 * ${material.groupBleed})`,
    backgroundColor: material.groupFill,
    boxShadow: material.groupShadow,
    borderRadius: material.groupRadius,
    cornerShape: corner.shape,
  },
  /** A group that destroys something marks its card, when it has one. */
  cardDanger: { boxShadow: material.dangerShadow },
  /**
   * One line of a group; `lineRuled` paints a subtle 16px-inset top hairline on
   * boxed/card surfaces (`material.rowRule`) and nothing on flat pages.
   */
  line: { minWidth: 0 },
  lineRuled: {
    backgroundImage: material.rowRule,
    backgroundRepeat: 'no-repeat',
    backgroundSize: `calc(100% - 2 * ${space[4]}) 1px`,
    backgroundPosition: `${space[4]} 0`,
  },

  /**
   * A setting: its name and what it does, and the control that sets it. The
   * control column hugs its content and the label column takes the rest —
   * settings render in a panel narrower than the window, so a column sized from
   * a breakpoint would eat the row and push the control past the clipped edge.
   */
  row: {
    display: { default: 'flex', [WIDE]: 'grid' },
    flexDirection: 'column',
    gridTemplateColumns: { default: null, [WIDE]: 'minmax(0, 1fr) auto' },
    alignItems: { default: 'stretch', [WIDE]: 'center' },
    gap: { default: space[2], [WIDE]: space[4] },
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  rowTop: { alignItems: { default: 'stretch', [WIDE]: 'start' } },
  /** An identity mark travels with its text inside the label column. */
  rowIdentity: { display: 'flex', alignItems: 'center', gap: space[3], minWidth: 0 },
  /** Helper copy is capped so it stays readable on a wide panel. */
  rowText: { minWidth: 0 },
  rowTextCapped: { maxWidth: { default: null, [WIDE]: '520px' } },
  rowLabel: { margin: 0, fontWeight: 400, lineHeight: type.leading, color: colors.label },
  rowHelper: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    textWrap: 'pretty',
    color: colors.secondaryLabel,
  },
  rowControl: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: { default: 'flex-start', [WIDE]: 'flex-end' },
    gap: space[2],
    minWidth: 0,
    paddingInlineStart: { default: 0, [WIDE]: space[4] },
    fontSize: text.bodySize,
  },
  rowControlTop: { alignSelf: { default: 'auto', [WIDE]: 'start' } },

  /** A row a person can open: the whole line answers the pointer with a light wash. */
  pressableLine: {
    borderRadius: material.rowRadius,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 2.5%)`,
    },
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  /** Transient focus wash when jumping to a setting from Settings search. */
  searchAnchor: {
    scrollMarginTop: '96px',
    borderRadius: material.rowRadius,
    cornerShape: corner.shape,
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: duration.normal,
    transitionTimingFunction: ease.standard,
  },
  searchHighlight: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 12%)`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, transparent, ${colors.accent} 32%)`,
  },

  /**
   * A group of an editor: a form is one surface, so a group is set apart by the
   * space above it and its heading, never by a bordered box inside the box.
   */
  formGroup: { display: 'flex', flexDirection: 'column', gap: space[3], paddingTop: space[2] },
  formGroupTitle: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: type.headingWeight,
    color: colors.label,
    textWrap: 'balance',
  },
  formGroupHint: {
    margin: 0,
    marginTop: '2px',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  /** A note or a switch inside a form: the region rung, a fill with no edge. */
  formBlock: {
    boxSizing: 'border-box',
    paddingInline: space[3],
    paddingBlock: '10px',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
  },

  /**
   * A row of a list a person moves through — the settings nav, the Projects
   * sources and folders: a sidebar row. No edge; the pointer's fill and the
   * current row's fill are washes of ink over whatever the row stands on.
   * Keyboard focus shows as the pointer's wash, not the shell's accent ring:
   * the dialog focuses a row when it opens, and from the keyboard that focus
   * is `:focus-visible`, which framed a row nobody chose.
   * Spread on a `<button>` or a link; it resets what a button brings.
   */
  listRow: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
    minWidth: 0,
    minHeight: '32px',
    paddingInline: space[2],
    paddingBlock: space[1],
    margin: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    cornerShape: corner.shape,
    // Ink washes rather than the palette's hover/selected fills: those are tuned
    // for the page rung and all but vanish on the nav's darker fill. 6% / 10%
    // so the current row reads clearly against the nav.
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 6%)`,
      ':focus-visible': `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    },
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    outline: {
      default: 'none',
      ':focus-visible': '2px solid transparent',
    },
    outlineOffset: '-2px',
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.bodySize,
    fontWeight: 400,
    lineHeight: type.leading,
    textAlign: 'start',
    textDecoration: 'none',
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  listRowSelected: {
    backgroundColor: {
      default: `color-mix(in oklab, transparent, ${colors.label} 10%)`,
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 10%)`,
      ':focus-visible': `color-mix(in oklab, transparent, ${colors.label} 10%)`,
    },
  },
  /** A list row's glyph: icons at rest are a hint. */
  listRowIcon: {
    display: 'inline-flex',
    flexShrink: 0,
    width: '16px',
    height: '16px',
    color: colors.tertiaryLabel,
  },
  listRowIconSelected: { color: colors.label },
  /**
   * The account entry's 24px avatar rides the icon column's centreline rather
   * than sitting in the box itself: 4px past each side keeps its centre on the
   * same X every row icon shares, and its label lands where the rows' do.
   */
  listRowAvatar: {
    // Avoid an inline line box adding descent space below the avatar.
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    marginInline: '-4px',
  },
  listRowLabel: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  listRowMeta: {
    flexShrink: 0,
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },

  /**
   * A row a person presses to go somewhere (a page, a dialog), drawn as a
   * settings row: the whole line is the target and a quiet mark at its end
   * says where it leads. Spread with `row` and `pressableLine`; it resets what
   * a button brings.
   */
  linkRow: {
    boxSizing: 'border-box',
    width: '100%',
    margin: 0,
    borderWidth: 0,
    borderStyle: 'none',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
  },
  /** A link row's end holds a control's height, so it is as tall as a row with a button. */
  linkEnd: { minHeight: control.small },
  /** A link row's answer: a figure in the label's ink, set before the mark. */
  linkValue: { color: colors.label, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  /** A link row's end mark: a hint, in the ink of a glyph at rest. */
  linkMark: { flexShrink: 0, width: '14px', height: '14px', color: colors.tertiaryLabel },

  /** Copy standing in for a card's rows: an empty list, a loading line. */
  cardNote: {
    margin: 0,
    paddingInline: space[4],
    paddingBlock: '10px',
    fontSize: text.footnoteSize,
    lineHeight: 1.375,
    textWrap: 'pretty',
    color: colors.secondaryLabel,
  },
  /** An empty list's one line when it carries the way to fill it. */
  cardNoteWithAction: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[4],
    paddingBlock: space[2],
  },
  /**
   * An empty catalog that teaches its way in: what the list will hold, one line
   * on what a record is for, and the page's add action, which leaves the header
   * while the list is empty so it is never offered twice.
   */
  emptyState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[1],
    paddingInline: space[4],
    paddingBlock: space[6],
  },
  emptyStateTitle: {
    margin: 0,
    fontSize: text.bodySize,
    fontWeight: type.headingWeight,
    lineHeight: type.leading,
    textWrap: 'balance',
    color: colors.label,
  },
  emptyStateDescription: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    textWrap: 'pretty',
    color: colors.secondaryLabel,
  },
  emptyStateAction: { marginTop: space[3] },
  /** A row whose control cannot be used here: its name steps back with it. */
  rowLabelDisabled: { color: colors.tertiaryLabel },
  /**
   * The column a settings page lays out in: sections stacked and set apart by
   * space, centred at a reading width once the panel is wide.
   * `settingContainerClass` in `./index.tsx` is this, as a class string.
   */
  container: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: material.pageGap,
    minWidth: 0,
    overflowX: 'hidden',
    paddingInline: space[4],
    paddingBlock: space[2],
    marginInline: { default: null, '@media (min-width: 768px)': 'auto' },
    maxWidth: { default: null, '@media (min-width: 768px)': '760px' },
  },
  /**
   * A page's own name, above its sections: one step up from a row and set in
   * weight, so the page reads as a document with a title — the modal header and
   * every page that names itself use this one style.
   */
  pageTitle: {
    margin: 0,
    fontSize: text.titleSize,
    fontWeight: type.titleWeight,
    lineHeight: 1.3,
    letterSpacing: text.headingTracking,
    textWrap: 'balance',
    color: colors.label,
  },
  /** A settings page: its sections stacked, set apart by space. */
  page: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[6],
    minWidth: 0,
  },
});

const RING = `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`;

/**
 * The catalogs (Agent Roles, MCP servers, providers, shares, prompt shortcuts)
 * and their editors. A catalog is one card per group with quiet inset row
 * hairlines and light hover fills, the group named from outside the card; an
 * editor is one surface whose groups are set apart by space, with its answers
 * at the end and no rule above them.
 */
export const settingsCatalog = stylex.create({
  /** A catalog page's lead sentence, above its sections. */
  intro: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: 1.375,
    textWrap: 'pretty',
    color: colors.secondaryLabel,
  },
  /** The heading's name, its count and what is still syncing, on one line. */
  heading: { display: 'flex', flexGrow: 1, alignItems: 'center', gap: space[2], minWidth: 0 },
  count: {
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  syncing: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
  },
  /** Groups of one catalog, stacked and set apart by space. */
  groups: { display: 'flex', flexDirection: 'column', gap: space[6], minWidth: 0 },
  group: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  /** A group's name, above its rows: a label, never a bordered pill. */
  groupHeading: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    margin: 0,
    paddingInline: material.headingInset,
    fontSize: text.headlineSize,
    fontWeight: type.titleWeight,
    lineHeight: text.headlineLeading,
    letterSpacing: text.headingTracking,
    textWrap: 'balance',
    color: colors.label,
  },
  groupHeadingLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  statusDot: {
    flexShrink: 0,
    width: '6px',
    height: '6px',
    borderRadius: '9999px',
    backgroundColor: colors.tertiaryLabel,
  },
  statusDotOnline: { backgroundColor: colors.success },
  /** Said to a screen reader and to nobody else. */
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    margin: '-1px',
    padding: 0,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },

  /** One record: the body opens it, the trailing cluster holds its quick actions. */
  row: { display: 'flex', alignItems: 'center', width: '100%', minWidth: 0 },
  /** The record's body as a button: it resets what a button brings. */
  rowMain: {
    boxSizing: 'border-box',
    display: 'flex',
    flexGrow: 1,
    alignItems: 'center',
    gap: '10px',
    minWidth: 0,
    margin: 0,
    paddingInline: space[4],
    paddingBlock: '10px',
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    outline: 'none',
    boxShadow: { default: 'none', ':focus-visible': RING },
    borderRadius: radius.medium,
  },
  /** The record's glyph, on a film of ink rather than a tile with an edge. */
  glyph: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    borderRadius: '6px',
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 5%)`,
    color: colors.secondaryLabel,
    fontSize: text.bodySize,
    lineHeight: 1,
  },
  body: { display: 'flex', flexDirection: 'column', flexGrow: 1, gap: '2px', minWidth: 0 },
  titleLine: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[2],
    rowGap: '2px',
    minWidth: 0,
  },
  name: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.label,
  },
  meta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
  },
  metaHint: { color: colors.tertiaryLabel },
  metaWarning: { color: colors.warning },
  truncate: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  mono: { fontFamily: 'var(--font-mono, ui-monospace, monospace)' },
  actions: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
    paddingInlineEnd: space[3],
  },
  icon: { flexShrink: 0, width: '14px', height: '14px' },
  iconSmall: { flexShrink: 0, width: '12px', height: '12px' },

  /** An editor's body and its answers, filling the dialog under its header. */
  editorForm: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    gap: space[4],
    minHeight: 0,
    minWidth: 0,
  },
  /**
   * The scrolling stack of groups. It reaches a little past the panel's padding
   * and gives it back, so a field's focus ring at the edge is not clipped.
   */
  editorBody: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    gap: space[3],
    minHeight: 0,
    overflowX: 'hidden',
    overflowY: 'auto',
    marginInline: `calc(-1 * ${space[1]})`,
    marginBlock: `calc(-1 * ${space[1]})`,
    paddingInline: space[1],
    paddingBlock: space[1],
  },
  /** A label and the message under it: one block. */
  stack: { display: 'flex', flexDirection: 'column', gap: space[1.5], minWidth: 0 },
  /** Two fields side by side once the panel is wide enough. */
  fieldPair: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'minmax(0, 1fr)',
      '@media (min-width: 640px)': 'repeat(2, minmax(0, 1fr))',
    },
    gap: space[3],
  },
  /** A switch in a `formBlock`: what it does on the left, the switch on the right. */
  blockRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[4],
  },
  blockText: { minWidth: 0 },
  blockTitle: { margin: 0, fontSize: text.bodySize, lineHeight: 1.375, color: colors.label },
  blockHint: {
    margin: 0,
    marginTop: '2px',
    fontSize: text.captionSize,
    lineHeight: 1.375,
    color: colors.secondaryLabel,
  },
});

/**
 * The size of a settings editor dialog (MCP server, Agent Role, Prompt
 * Shortcut). The width rides `Dialog.Content`'s `width` prop — the panel's own
 * width is a StyleX declaration, and a second one on the same element is
 * ordered by the stylesheet rather than the caller. The height cap composes
 * through the panel's typed StyleX input.
 */
export const SETTINGS_EDITOR_DIALOG_WIDTH = '620px';
export const settingsEditorDialogStyles = stylex.create({
  panel: { maxHeight: 'min(680px, 88dvh)' },
});
