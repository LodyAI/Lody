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
 * Mobile indentation: one 20px step per level, so a child's tree marker sits
 * just past its parent's first letter and 16px clear of the parent's guide
 * (see {@link TODAY_MOBILE}); deeper reading goes through the Focus view.
 */
export function todayMobileIndentPx(depth: number): number {
  return depth <= 0 ? 0 : depth * TODAY_MOBILE.indent;
}

/**
 * Mobile row geometry, in px. One grid serves every row, guide line and the
 * chrome around them:
 * - the page gutter (`page`) is the left edge of date headings, the hero title,
 *   breadcrumbs and depth-0 tree slots: no control starts inside it, so the
 *   iOS edge-back swipe never lands on one;
 * - column 1 of every row is its tree slot (`slot` wide, a 40px-tall target):
 *   `•` for a leaf (tap = Focus), `▸`/`▾` for a parent (tap = fold), centred on
 *   `markerX` and on the first text line (`lineHeight` + `padBlock` above);
 * - a to-do adds column 2, its own `todoSlot`-wide checkbox target after
 *   `slotGap`: the two marker centres are `slot / 2 + slotGap + todoSlot / 2`
 *   = 34px apart, so neither tap can land on the other, and a leaf that gains
 *   children only turns `•` into `▾` in place;
 * - text starts after the last slot and `slotGap`;
 * - a guide for ancestor level L runs at `todayMobileIndentPx(L) + markerX`,
 *   through that ancestor's `▾`;
 * - the top bar's icon buttons centre `chromeIconInset` from either edge.
 */
export const TODAY_MOBILE = {
  page: 16,
  slot: 30,
  markerX: 15,
  todoSlot: 30,
  slotGap: 4,
  indent: 20,
  lineHeight: 26,
  padBlock: 7,
  hitSize: 40,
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
  mobileSlot: '30px',
  mobileTodoSlot: '30px',
  mobileSlotGap: '4px',
  mobileLineHeight: '26px',
  mobilePadBlock: '7px',
  mobileHit: '40px',
  mobileChromeInset: '6px',
});

/** The scroll surface: a zoomed node without children shows its "+" while it is hovered. */
export const todaySurfaceMarker = stylex.defineMarker();
