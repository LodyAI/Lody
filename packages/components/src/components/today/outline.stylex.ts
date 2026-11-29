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
 * Mobile indentation: one 20px step per level. 20px is the narrowest step that
 * fits a child's fold chevron between its parent's guide line and its own
 * checkbox with 2px of air on each side (see {@link TODAY_MOBILE}); deeper
 * reading goes through the Focus view rather than narrower steps.
 */
export function todayMobileIndentPx(depth: number): number {
  return depth <= 0 ? 0 : depth * TODAY_MOBILE.indent;
}

/**
 * Mobile row geometry, in px. One grid serves every row, guide line and the
 * chrome around them:
 * - the page gutter (`page`) is the left edge of date headings, the hero title,
 *   breadcrumbs and depth-0 leading slots, and the right edge of row content;
 * - a row's leading slot (`slot` wide) centres its dot or checkbox on
 *   `markerX` and on the first text line (`lineHeight` + `padBlock` above);
 * - text starts `slot + slotGap` in; a child's marker centre lands just past
 *   its parent's first letter (`indent + markerX`);
 * - a guide for ancestor level L runs at `todayMobileIndentPx(L) + markerX`,
 *   through that ancestor's marker centre;
 * - a row with children hangs its fold chevron left of its slot, centred at
 *   `foldX` (negative: in the parent's indent, or the page gutter at depth 0).
 *   Its glyph spans foldX ± 3, so it clears the parent's guide
 *   (`markerX - indent` = -8) and a checkbox's left edge (`markerX - 9` = 3) by
 *   2px each; the marker never moves, so leaf and parent text stay aligned;
 * - the top bar's icon buttons centre `chromeIconInset` from either edge.
 */
export const TODAY_MOBILE = {
  page: 16,
  slot: 24,
  markerX: 12,
  slotGap: 4,
  indent: 20,
  foldX: -2,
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
});

/** The scroll surface: a zoomed node without children shows its "+" while it is hovered. */
export const todaySurfaceMarker = stylex.defineMarker();
