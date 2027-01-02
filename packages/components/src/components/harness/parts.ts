import * as stylex from '@stylexjs/stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { hx } from './harness.tokens.stylex';

const hxBreathe = stylex.keyframes({
  '0%, 100%': { opacity: 1, transform: 'scale(1)' },
  '50%': { opacity: 0.68, transform: 'scale(0.9)' },
});

/**
 * What every harness view draws, ported rule for rule from the design source
 * (`~/dev/ui/app/features/harness/harness.css`): the panel column, a card of
 * ruled rows, a provider record, a tag, a dot, a provider's mark, the segmented
 * track and the inline empty state.
 *
 * Two of the source sheet's mechanisms do not survive the move to StyleX, and
 * the difference is stated here rather than hidden:
 *   · `> * + *` rules between siblings are `…Ruled` styles the view applies to
 *     every child but the first, because StyleX has no child combinator.
 *   · `[data-active]`, `[data-status]` and `[data-on]` selectors are variant
 *     styles the view chooses between, for the same reason.
 * Every value is the sheet's own.
 */
export const parts = stylex.create({
  /** A page's blocks, stacked. */
  panel: { display: 'grid', gap: '16px' },

  /** Small print under a group: a lock and one sentence. */
  footnote: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '7px',
    fontSize: text.footnoteSize,
    color: hx.faint,
  },
  footnoteGlyph: { flex: 'none', marginTop: '2px' },

  error: { marginTop: '6px', fontSize: text.footnoteSize, color: hx.err },

  /** A group of records: one card, a line between each pair of rows. */
  list: {
    display: 'grid',
    borderRadius: '12px',
    backgroundColor: hx.panel,
    boxShadow: `${hx.card}, 0 0 0 1px ${hx.lineSoft}`,
    overflow: 'hidden',
  },
  /** The rule between two records: longhands, because a shorthand whose colour
   *  is a `color-mix()` loses its width when StyleX expands it. */
  listRuled: { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: hx.lineSoft },

  /** A setting: what it is, and the control that sets it. */
  rows: {
    display: 'grid',
    borderRadius: '12px',
    boxShadow: `${hx.card}, 0 0 0 1px ${hx.lineSoft}`,
    backgroundColor: hx.panel,
    overflow: 'hidden',
  },
  row: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: '20px',
    rowGap: '10px',
    padding: {
      default: '13px 16px',
      '@media (max-width: 600px)': '12px 14px',
    },
    minHeight: '58px',
  },
  rowText: {
    minWidth: 'min(10rem, 100%)',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '10rem',
  },
  rowTitle: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '7px',
    fontWeight: 540,
    color: hx.ink,
  },
  rowTitleGlyph: { color: hx.muted },
  rowHint: { marginTop: '2px', fontSize: text.footnoteSize, lineHeight: 1.45, color: hx.muted },
  rowControl: {
    flex: 'none',
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '8px',
    marginInlineStart: 'auto',
    maxWidth: '100%',
  },

  /** A provider: its mark, what it is and how it is reached, then its one action. */
  prov: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: '12px',
    rowGap: '8px',
    padding: '12px 14px',
    minHeight: '58px',
    backgroundColor: {
      default: hx.panel,
      '@media (hover: hover)': {
        default: hx.panel,
        ':hover': `color-mix(in oklab, ${hx.ink} 2.5%, ${hx.panel})`,
      },
    },
    transitionProperty: 'background-color',
    transitionDuration: '0.15s',
  },
  provConnected: {
    backgroundImage: `linear-gradient(90deg, color-mix(in oklab, ${hx.ok} 8%, transparent), transparent 42%)`,
  },
  provLead: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '12px',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '11rem',
    minWidth: 'min(11rem, 100%)',
  },
  provText: { minWidth: 0, flex: 1 },
  provName: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: '8px',
    rowGap: '4px',
    minWidth: 0,
    fontWeight: 560,
    color: hx.ink,
  },
  provTitleText: {
    minWidth: 0,
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
  },
  provSpinner: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    color: hx.muted,
  },
  provSub: {
    fontSize: text.footnoteSize,
    lineHeight: 1.4,
    color: hx.muted,
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
    overflow: 'hidden',
    overflowWrap: 'anywhere',
  },
  provMeta: { fontSize: text.captionSize, color: hx.faint },
  provActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: '6px',
    marginInlineStart: 'auto',
  },
  /**
   * A select sitting in `provActions` beside another action. The field well
   * fills its column (`width: 100%`) for stacked forms, which here would take
   * the whole action cluster and wrap the button after it onto a second line.
   */
  provSelect: { width: 'auto' },
  provWait: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: text.footnoteSize,
    color: hx.muted,
  },
  provKey: { gridColumn: '2 / -1', overflow: 'hidden' },
  provKeyRow: { display: 'flex', gap: '6px', paddingTop: '10px', margin: '0 1px 1px' },

  /** A group that has nothing in it yet. */
  emptyInline: {
    padding: '22px 20px',
    borderRadius: '12px',
    textAlign: 'center',
    fontSize: text.footnoteSize,
    lineHeight: 1.5,
    color: hx.muted,
    backgroundColor: hx.sunken,
    boxShadow: `inset 0 0 0 1px ${hx.lineSoft}`,
  },

  /** Machined inline notice banner replacing raw unstyled status/error text. */
  notice: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: {
      default: 'nowrap',
      '@media (max-width: 600px)': 'wrap',
    },
    gap: '12px',
    padding: '10px 12px 10px 13px',
    borderRadius: '11px',
    fontSize: text.footnoteSize,
    lineHeight: 1.45,
    color: hx.muted,
    backgroundColor: hx.sunken,
    boxShadow: `inset 0 0 0 1px ${hx.lineSoft}`,
  },
  noticeInfo: {
    color: hx.text,
    backgroundColor: `color-mix(in oklab, ${hx.accent} 6%, ${hx.sunken})`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${hx.accent} 22%, ${hx.lineSoft})`,
  },
  noticeWarning: {
    color: hx.text,
    backgroundColor: `color-mix(in oklab, ${hx.warn} 8%, ${hx.sunken})`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${hx.warn} 26%, ${hx.lineSoft})`,
  },
  noticeDanger: {
    color: hx.err,
    backgroundColor: `color-mix(in oklab, ${hx.err} 7%, ${hx.sunken})`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${hx.err} 25%, ${hx.lineSoft})`,
  },
  noticeLead: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '9px',
    minWidth: 0,
    flex: 1,
  },
  noticeIcon: {
    flexShrink: 0,
    marginTop: '1.5px',
    display: 'inline-grid',
    placeItems: 'center',
    color: 'inherit',
    opacity: 0.85,
  },
  noticeBody: { minWidth: 0, flex: 1 },
  noticeTitle: { display: 'block', fontWeight: 560, color: hx.ink, marginBottom: '1px' },
  noticeDetail: {
    display: 'block',
    marginTop: '4px',
    fontFamily: 'var(--font-mono, ui-monospace, "SF Mono", Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: 1.4,
    color: hx.muted,
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
  },
  noticeSticky: {
    position: 'sticky',
    top: '12px',
    zIndex: 3,
    boxShadow: `${hx.float}, inset 0 0 0 1px color-mix(in oklab, ${hx.err} 28%, ${hx.lineSoft})`,
  },
  noticeAction: { flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: '6px' },

  /** Calm architectural loading placeholders preserving exact row geometry. */
  skeletonWrap: { display: 'grid', gap: '8px' },
  skeletonCaption: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '7px',
    paddingInline: '2px',
    fontSize: text.footnoteSize,
    color: hx.muted,
  },
  skeletonRow: {
    display: 'grid',
    gridTemplateColumns: 'auto 1fr auto',
    alignItems: 'center',
    columnGap: '12px',
    padding: '12px 14px',
    minHeight: '58px',
  },
  skeletonMark: {
    width: '30px',
    height: '30px',
    borderRadius: '8px',
    backgroundColor: hx.sunken,
    boxShadow: `inset 0 0 0 1px ${hx.lineSoft}`,
  },
  skeletonLines: { display: 'grid', gap: '6px', minWidth: 0 },
  skeletonTitle: {
    height: '11px',
    width: '34%',
    minWidth: '88px',
    borderRadius: '5px',
    backgroundColor: `color-mix(in oklab, ${hx.ink} 8%, transparent)`,
  },
  skeletonSub: {
    height: '9px',
    width: '56%',
    minWidth: '132px',
    borderRadius: '4px',
    backgroundColor: `color-mix(in oklab, ${hx.ink} 5%, transparent)`,
  },
  skeletonPill: {
    height: '26px',
    width: '74px',
    borderRadius: '7px',
    backgroundColor: hx.sunken,
    boxShadow: `inset 0 0 0 1px ${hx.lineSoft}`,
  },

  /** A standing fact about the thing beside it. */
  tag: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    height: '19px',
    padding: '0 7px',
    borderRadius: '999px',
    fontSize: text.captionSize,
    fontWeight: 500,
    color: hx.muted,
    backgroundColor: hx.sunken,
    boxShadow: `inset 0 0 0 1px ${hx.lineSoft}`,
    whiteSpace: 'nowrap',
  },
  tagOk: {
    color: hx.ok,
    backgroundColor: hx.okSoft,
    boxShadow: 'none',
  },
  tagWarn: {
    color: hx.warn,
    backgroundColor: `color-mix(in oklab, ${hx.warn} 12%, transparent)`,
    boxShadow: 'none',
  },
  tagErr: {
    color: hx.err,
    backgroundColor: `color-mix(in oklab, ${hx.err} 12%, transparent)`,
    boxShadow: 'none',
  },

  /** Reachability as one dot. */
  dot: {
    width: '7px',
    height: '7px',
    flexShrink: 0,
    display: 'inline-block',
    borderRadius: '999px',
    backgroundColor: hx.faint,
  },
  dotOnline: { backgroundColor: hx.ok, boxShadow: `0 0 0 3px ${hx.okSoft}` },
  dotIdle: { backgroundColor: hx.warn },
  dotLive: {
    backgroundColor: hx.ok,
    boxShadow: `0 0 0 3px ${hx.okSoft}`,
    animationName: {
      default: hxBreathe,
      '@media (prefers-reduced-motion: reduce)': 'none',
    },
    animationDuration: '2s',
    animationIterationCount: 'infinite',
    animationTimingFunction: 'ease-in-out',
  },

  /** A provider's mark: the product's glyph, or its initial on its own tint. */
  mark: {
    flexShrink: 0,
    display: 'inline-grid',
    placeItems: 'center',
    borderRadius: '28%',
    fontWeight: 650,
    color: '#fff',
    backgroundImage: `linear-gradient(180deg, color-mix(in srgb, var(--tint) 82%, #fff), var(--tint))`,
    // Every edge is drawn inside the box: a mark sits flush against clip edges,
    // and an outer ring loses its left pixel there.
    boxShadow: `inset 0 1px 0 rgb(255 255 255 / 0.3), inset 0 -1px 0 rgb(0 0 0 / 0.1), inset 0 0 0 1px color-mix(in srgb, var(--tint) 70%, #000)`,
    letterSpacing: '-0.02em',
  },
  markGlyph: { width: '58%', height: '58%' },
  glyph: { flexShrink: 0 },
  glyphFill: { fill: 'color-mix(in srgb, currentColor 8%, transparent)' },

  /** One answer out of a few: a sunken track with a thumb that travels. */
  seg: {
    // The thumb is measured against this track, so the track is its containing
    // block; without it the thumb lands on whatever ancestor is positioned.
    position: 'relative',
    display: 'inline-flex',
    maxWidth: '100%',
    overflowX: 'auto',
    scrollbarWidth: 'none',
    padding: '2px',
    gap: '1px',
    borderRadius: '9px',
    backgroundColor: hx.sunken,
    boxShadow: `inset 0 0 0 1px ${hx.lineSoft}, inset 0 1px 2px rgb(0 0 0 / 0.03)`,
  },
  segItem: {
    position: 'relative',
    height: '28px',
    padding: '0 11px',
    borderRadius: '7px',
    color: {
      default: hx.muted,
      '@media (hover: hover)': {
        default: hx.muted,
        ':hover': hx.ink,
      },
    },
    fontWeight: 500,
    transitionProperty: 'color',
    transitionDuration: '0.15s',
    whiteSpace: 'nowrap',
    WebkitTapHighlightColor: 'transparent',
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 2px ${hx.accent}` },
  },
  segItemSm: { height: '24px', padding: '0 9px', fontSize: text.footnoteSize },
  segItemActive: { color: hx.ink },
  segDisabled: { opacity: 0.5 },
  segLabel: { position: 'relative', display: 'inline-flex', alignItems: 'center', gap: '5px' },

  /** The device switcher's row menu items, and the menu itself. */
  pop: {
    zIndex: 80,
    padding: '5px',
    borderRadius: '12px',
    backgroundColor: hx.panel,
    boxShadow: `${hx.highlight}, ${hx.float}`,
  },
  popLabel: {
    padding: '7px 9px 5px',
    fontSize: text.captionSize,
    fontWeight: 500,
    letterSpacing: '0.01em',
    color: hx.faint,
  },
  popItem: {
    width: '100%',
    minHeight: '32px',
    display: 'flex',
    alignItems: 'center',
    gap: '9px',
    padding: '5px 8px',
    borderRadius: '8px',
    textAlign: 'start',
    color: hx.text,
    transitionProperty: 'background',
    transitionDuration: '0.12s',
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    boxShadow: { default: 'none', ':focus-visible': `inset 0 0 0 2px ${hx.accent}` },
    backgroundColor: {
      default: 'transparent',
      ':hover': hx.hover,
      ':focus-visible': hx.hover,
    },
  },
  popItemDevice: { minHeight: '42px' },
  popGlyph: {
    position: 'relative',
    width: '28px',
    height: '28px',
    flexShrink: 0,
    display: 'grid',
    placeItems: 'center',
    borderRadius: '8px',
    backgroundColor: hx.sunken,
    color: hx.muted,
    boxShadow: `inset 0 0 0 1px ${hx.lineSoft}`,
  },
  popTwo: { display: 'grid', minWidth: 0, flex: 1 },
  popTwoName: { fontWeight: 520, color: hx.ink },
  popTwoMeta: { fontSize: text.captionSize, color: hx.muted },
  popCheck: { width: '14px', flexShrink: 0, color: hx.ink },
  popPlus: {
    width: '28px',
    height: '22px',
    display: 'grid',
    placeItems: 'center',
    color: hx.muted,
  },
  popSep: { height: '1px', marginBlock: '5px', marginInline: '-5px', backgroundColor: hx.lineSoft },

  /** The one layer a group measures and moves: a tab's tint, a control's thumb,
   *  a card's ring. It belongs to the container, so it never inherits an item's
   *  stacking context or clipping box while it travels. */
  pill: {
    position: 'absolute',
    top: 0,
    left: 0,
    zIndex: 0,
    pointerEvents: 'none',
    backgroundColor: hx.hover,
  },
  thumb: {
    position: 'absolute',
    top: 0,
    left: 0,
    zIndex: 0,
    pointerEvents: 'none',
    backgroundColor: hx.panel,
    boxShadow: '0 1px 2px hsl(0 0% 0% / 0.08)',
  },
  ring: {
    position: 'absolute',
    top: 0,
    left: 0,
    zIndex: 2,
    pointerEvents: 'none',
    borderWidth: '1.5px',
    borderStyle: 'solid',
    borderColor: hx.accent,
  },

  /** A small square button that is only a glyph. */
  iconBtn: {
    width: '28px',
    height: '28px',
    flexShrink: 0,
    display: 'inline-grid',
    placeItems: 'center',
    borderRadius: '8px',
    color: hx.muted,
    transitionProperty: 'background, color',
    transitionDuration: '0.15s',
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 2px ${hx.accent}` },
    ':hover': { color: hx.ink, backgroundColor: hx.hover },
  },

  /** An action written as a word, underlined. */
  link: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    borderRadius: '4px',
    color: hx.muted,
    fontSize: text.subheadlineSize,
    fontWeight: 500,
    textDecoration: 'underline',
    textDecorationColor: hx.line,
    textUnderlineOffset: '3px',
    cursor: 'pointer',
    transitionProperty: 'color, text-decoration-color',
    transitionDuration: '0.15s',
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 2px ${hx.accent}` },
    ':hover': { color: hx.ink, textDecorationColor: 'currentColor' },
  },
  linkDanger: { ':hover': { color: hx.err } },

  /** A field's shell, where the control is not a design-system input. */
  input: {
    width: '100%',
    height: '32px',
    padding: '0 10px',
    borderWidth: 0,
    borderRadius: '8px',
    fontFamily: 'inherit',
    fontSize: { default: 'inherit', '@media (max-width: 639px)': text.headlineSize },
    color: hx.ink,
    backgroundColor: hx.panel,
    boxShadow: {
      default: `inset 0 1px 2px rgb(0 0 0 / 0.04), 0 0 0 1px ${hx.line}`,
      ':focus-visible': `0 0 0 1px ${hx.accent}, 0 0 0 4px ${hx.accentSoft}`,
    },
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    transitionProperty: 'box-shadow',
    transitionDuration: '0.15s',
    '::placeholder': { color: hx.faint },
  },
  inputMono: {
    fontFamily: 'var(--font-mono, ui-monospace, "SF Mono", Menlo, monospace)',
    fontSize: text.subheadlineSize,
  },

  /** The harness's own prose scale, at the surface's 13px base. */
});
