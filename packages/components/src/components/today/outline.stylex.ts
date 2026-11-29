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

/** Mobile indentation per nesting level: compact and diminishing at deep levels so 375pt stays readable. */
export function todayMobileIndentPx(depth: number): number {
  if (depth <= 0) return 0;
  let total = 0;
  for (let level = 1; level <= depth; level += 1) {
    total += level <= 3 ? 16 : level <= 5 ? 12 : 10;
  }
  return total;
}

/**
 * Mobile row geometry, in px. One grid serves every row, guide line and the
 * chrome around them:
 * - the page gutter (`page`) is the left edge of date headings, the hero title,
 *   breadcrumbs and depth-0 leading slots, and the right edge of row content;
 * - a row's leading slot (`slot` wide) centres its dot or checkbox on
 *   `markerX` and on the first text line (`lineHeight` + `padBlock` above);
 * - text starts `slot + slotGap` in, which is exactly where the next level's
 *   marker centre lands (`markerX + 16`), so a child's dot sits under its
 *   parent's first letter;
 * - a guide for ancestor level L runs at `todayMobileIndentPx(L) + markerX`,
 *   through that ancestor's marker centre;
 * - the top bar's icon buttons centre `chromeIconInset` from either edge, and
 *   the row-end fold button hangs into the page gutter to share that axis.
 */
export const TODAY_MOBILE = {
  page: 16,
  slot: 24,
  markerX: 12,
  slotGap: 4,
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
  mobileSlot: '24px',
  mobileSlotGap: '4px',
  mobileLineHeight: '26px',
  mobilePadBlock: '7px',
  mobileHit: '40px',
  mobileChromeInset: '6px',
  // How far the row-end fold button reaches into the page gutter so its
  // centre shares the top bar's icon axis: page - chromeInset.
  mobileFoldHang: '-10px',
});

/** The scroll surface: a zoomed node without children shows its "+" while it is hovered. */
export const todaySurfaceMarker = stylex.defineMarker();
