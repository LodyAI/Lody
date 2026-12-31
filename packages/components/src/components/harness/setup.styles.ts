import * as stylex from '@stylexjs/stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { hx } from './harness.tokens.stylex';

/**
 * The first-run wizard as a page of the pane: where you are, the one decision
 * in front of you, and the way on. Ported from the design source; the sheet's
 * three-column layout folds into the pane's one column, which is the layout the
 * source states for a narrow surface.
 */
export const setupStyles = stylex.create({
  setup: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    minWidth: 0,
  },

  /** One row: the step, how far the path has gone, and what this step is. */
  meta: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    flexWrap: 'wrap',
    minWidth: 0,
  },
  count: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '6px',
    fontSize: '40px',
    fontWeight: 600,
    letterSpacing: '-0.04em',
    lineHeight: 1,
    color: hx.ink,
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
    paddingBlock: '2px',
  },
  countTotal: {
    fontStyle: 'normal',
    fontSize: text.calloutSize,
    fontWeight: 500,
    letterSpacing: 0,
    color: hx.faint,
  },
  /** The path, as one bar per step. */
  segments: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    margin: 0,
    padding: 0,
    listStyle: 'none',
  },
  segment: {
    width: '18px',
    height: '4px',
    borderRadius: '999px',
    backgroundColor: hx.line,
    transitionProperty: 'background',
    transitionDuration: '0.25s',
    transitionTimingFunction: hx.ease,
  },
  segmentReached: { backgroundColor: hx.ink },
  stepname: {
    minWidth: 0,
    fontSize: text.footnoteSize,
    color: hx.muted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },

  center: { position: 'relative', minWidth: 0 },
  card: {
    position: 'relative',
    borderRadius: hx.rLg,
    backgroundColor: hx.panel,
    boxShadow: `${hx.highlight}, ${hx.card}`,
  },
  /** Four registration marks on the card's corners: a frame, never a border. */
  corner: {
    position: 'absolute',
    width: '7px',
    height: '7px',
    borderRadius: '1.5px',
    backgroundColor: hx.page,
    boxShadow: `inset 0 0 0 1px ${hx.guide}`,
    zIndex: 1,
  },
  cornerTopStart: { top: '-3.5px', insetInlineStart: '-3.5px' },
  cornerTopEnd: { top: '-3.5px', insetInlineEnd: '-3.5px' },
  cornerBottomStart: { bottom: '-3.5px', insetInlineStart: '-3.5px' },
  cornerBottomEnd: { bottom: '-3.5px', insetInlineEnd: '-3.5px' },

  body: { overflow: 'hidden', borderRadius: `${hx.rLg} ${hx.rLg} 0 0` },
  bodyInner: {
    position: 'relative',
    padding: {
      default: '24px 24px 22px',
      '@media (max-width: 600px)': '18px 16px 16px',
    },
  },
  head: { display: 'grid', gap: '5px', marginBlockEnd: '20px' },
  title: {
    margin: 0,
    fontSize: text.titleSize,
    fontWeight: 600,
    letterSpacing: text.headingTracking,
    color: hx.ink,
  },
  lede: { margin: 0, fontSize: text.subheadlineSize, color: hx.muted, textWrap: 'pretty' },

  /**
   * The way on stays reachable while the step above it scrolls. Its fill is a
   * layer rather than its own background so the bar's outline can change: see
   * `footFill`.
   */
  foot: {
    position: 'sticky',
    bottom: 0,
    zIndex: 2,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: {
      default: 'nowrap',
      '@media (max-width: 600px)': 'wrap',
    },
    gap: '12px',
    padding: {
      default: '10px 12px 10px 16px',
      '@media (max-width: 600px)': '10px 12px',
    },
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: hx.lineSoft,
  },
  /**
   * Two of these stack under the bar's content, one per outline. Floating over a
   * step taller than the pane, the bar ends nowhere, so its corners are square —
   * rounded ones cut two notches out of the card's straight sides. Landed on the
   * card's bottom it *is* the card's bottom edge and takes the card's corners,
   * which the card cannot give it: its corner marks sit outside its box, so the
   * box cannot be the thing that clips. The landed layer is clipped to the card's
   * own arc instead (drawn from the bar's measured box in `setup.tsx`), and the
   * two crossfade so the landing is not a pop.
   */
  footFill: {
    position: 'absolute',
    inset: 0,
    zIndex: -1,
    backgroundColor: hx.sunken,
    transitionProperty: 'opacity',
    transitionDuration: '0.18s',
    transitionTimingFunction: hx.ease,
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '0s' },
  },
  footFillAway: { opacity: 0 },
  /** The `<clipPath>` the landed layer points at: present, never painted. */
  footClipDefs: { position: 'absolute', width: 0, height: 0 },
  footActions: { display: 'flex', alignItems: 'center', gap: '4px', marginInlineStart: 'auto' },
  footHint: { fontSize: text.footnoteSize, color: hx.faint },
});
