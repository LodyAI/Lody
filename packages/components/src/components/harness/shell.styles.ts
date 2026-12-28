import * as stylex from '@stylexjs/stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { hx } from './harness.tokens.stylex';

/**
 * The shell: the page column the settings pane gives this surface, the device
 * switcher and its menu, and the empty state. Ported from the design source;
 * every value is the sheet's.
 */
export const shell = stylex.create({
  /**
   * The pane header puts its title in a 760px column inset by 16px, centred in
   * the pane. The surface takes the same column so the page title and the page
   * itself start on one line.
   */
  surface: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '760px',
    marginInline: 'auto',
    paddingInline: '16px',
    display: 'flex',
    flexDirection: 'column',
    color: hx.text,
    fontFamily: 'var(--font-sans, ui-sans-serif, system-ui, -apple-system, sans-serif)',
    fontSize: text.subheadlineSize,
    lineHeight: 1.45,
    fontFeatureSettings: "'cv11', 'ss01', 'ss03'",
    /**
     * The clip belongs to the padded column, not to the content column inside
     * it: a card's edge is a 1px ring drawn outside its box, and clipping at
     * the content edge cuts that ring off along both sides of every card.
     */
    overflowX: 'clip',
  },
  /** The pane is the scroller; the surface does not scroll inside it. */
  body: { flexGrow: 1, minHeight: 0, overflowY: 'visible' },

  /* ── device switcher ─────────────────────────────────────────────────── */

  switcherWrap: { position: 'relative' },
  switcher: {
    height: '30px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    padding: '0 9px 0 6px',
    borderRadius: '9px',
    backgroundColor: hx.panel,
    boxShadow: {
      default: `${hx.raise}, inset 0 0 0 1px ${hx.lineSoft}`,
      ':hover': `${hx.raise}, inset 0 0 0 1px ${hx.line}`,
      ':focus-visible': `0 0 0 2px ${hx.accent}`,
    },
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    color: hx.ink,
    fontWeight: 520,
    transitionProperty: 'box-shadow, transform, background-color',
    transitionDuration: '0.16s, 0.12s, 0.16s',
    transitionTimingFunction: hx.ease,
    ':hover': {
      backgroundColor: `color-mix(in oklab, ${hx.ink} 3%, ${hx.panel})`,
    },
    ':active': { transform: 'scale(0.985)' },
  },
  switcherGlyph: {
    position: 'relative',
    width: '20px',
    height: '20px',
    display: 'grid',
    placeItems: 'center',
    borderRadius: '6px',
    backgroundColor: hx.sunken,
    color: hx.muted,
  },
  switcherName: {
    display: 'inline-block',
    maxWidth: '160px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  switcherChev: { color: hx.faint },
  switcherMenu: {
    position: 'absolute',
    insetInlineEnd: 0,
    top: 'calc(100% + 8px)',
    width: '290px',
    transformOrigin: 'top right',
  },
  /** A dot on a glyph's corner. */
  dotOnGlyph: {
    position: 'absolute',
    insetInlineEnd: '-2px',
    bottom: '-2px',
    display: 'grid',
    lineHeight: 0,
  },

  /* ── the empty state ─────────────────────────────────────────────────── */

  empty: {
    position: 'relative',
    minHeight: '100%',
    display: 'flex',
    justifyContent: 'center',
    padding: '56px 0 72px',
  },
  emptyInner: {
    position: 'relative',
    width: 'min(760px, 100%)',
    display: 'grid',
    gap: '28px',
    justifyItems: 'center',
  },
  /** The wizard is a page of the pane, not an overlay. */
  setupPage: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minHeight: '100%',
  },
});
