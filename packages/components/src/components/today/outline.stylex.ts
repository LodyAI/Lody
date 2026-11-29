import * as stylex from '@stylexjs/stylex';
import { createContext } from 'react';

/**
 * At the window's edge (pinned, sidebar hidden) a top row has no margin left
 * of its fold toggle, so the row's "⋯" button sits at the row's end instead.
 */
export const TodayMoreAtEndContext = createContext(false);

/**
 * True when Today renders its touch-first mobile surface (mobile browsers,
 * Capacitor and Android). Desktop pages, pinned columns and standalone windows
 * stay false. Behavior: specs/today-outline.md (Mobile and native iOS).
 */
export const TodayMobileContext = createContext(false);

/** The leading slot's marker centre for a mobile row at `depth` (see {@link TODAY_MOBILE}). */
export function todayMobileMarkerX(depth: number): number {
  return todayMobileIndentPx(depth) + TODAY_MOBILE.markerX;
}

/**
 * Mobile indentation: one 18px step per level, so a child's tree mark lands
 * just past its parent's first letter (see {@link TODAY_MOBILE}); deeper
 * reading goes through the Focus view.
 */
export function todayMobileIndentPx(depth: number): number {
  return depth <= 0 ? 0 : depth * TODAY_MOBILE.indent;
}

/**
 * Mobile row geometry, in px. Visual spacing stays tight (mark, checkbox and
 * text read as one unit); touch targets grow invisibly instead of the gaps.
 * - `page` is the left edge of date headings, the hero title and breadcrumbs.
 *   A depth-0 tree mark centres `markerX` past it, so its dot starts 4px in:
 *   the optical edge of the outline meets the heading's;
 * - column 1, the tree slot (`slot` wide): `•` on a leaf (tap = Focus), `▸`/`▾`
 *   on a parent (tap = fold); text follows after `slotGap`;
 * - a to-do inserts its `checkbox` after the slot and `slotGap`, then
 *   `checkboxGap` before the text; a leaf gaining children only turns `•` into
 *   `▾`, so nothing moves;
 * - each first line is `lineHeight` with `padBlock` above and below; marks
 *   centre on it and a single-line row is `row` tall;
 * - targets are `hitSize` tall (2px past the row each way). The tree target
 *   reaches `treeHitStart` left of the slot (`treeHitStartEdge` at depth 0,
 *   clear of the iOS edge-back swipe) to `hitSplit`; the checkbox target runs
 *   from `hitSplit` to where the text starts. They never overlap;
 * - a guide for ancestor level L runs at `todayMobileIndentPx(L) + markerX`,
 *   through that ancestor's mark.
 */
export const TODAY_MOBILE = {
  page: 16,
  slot: 14,
  markerX: 7,
  slotGap: 6,
  checkbox: 18,
  checkboxGap: 8,
  indent: 18,
  lineHeight: 26,
  padBlock: 5,
  row: 36,
  hitSize: 40,
  treeHitStart: -12,
  treeHitStartEdge: -8,
  hitSplit: 16,
  chromeInset: 6,
  chromeIconInset: 26,
} as const;

/** Today outline geometry shared by the rows and the surface around them. */
export const todayOutline = stylex.defineConsts({
  /**
   * How far a row's fold toggle hangs left of the text column, so the bullet
   * dot's left edge lines up with the date heading: the 12px toggle (it sits
   * flush against the bullet box) + the dot's inset in its 16px box (5). The
   * toggle's centre is 14px left of the dot's. The surface reserves it beyond
   * its gutter.
   */
  foldOverhang: '17px',
  // `TODAY_MOBILE` as style values (StyleX reads only `.stylex` constants).
  mobilePage: '16px',
  mobileSlot: '14px',
  mobileSlotGap: '6px',
  mobileCheckbox: '18px',
  mobileCheckboxGap: '8px',
  mobileLineHeight: '26px',
  mobilePadBlock: '5px',
  mobileRow: '36px',
  mobileHit: '40px',
  mobileChromeInset: '6px',
});

/** The scroll surface: a zoomed node without children shows its "+" while it is hovered. */
export const todaySurfaceMarker = stylex.defineMarker();
