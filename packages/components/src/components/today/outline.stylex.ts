import * as stylex from '@stylexjs/stylex';
import { createContext } from 'react';

/**
 * At the window's edge (pinned, sidebar hidden) a top row has no margin left
 * of its fold toggle, so the row's "⋯" button sits at the row's end instead.
 */
export const TodayMoreAtEndContext = createContext(false);

export const TodayMobileContext = createContext(false);

export function todayMobileMarkerX(depth: number): number {
  return todayMobileIndentPx(depth) + TODAY_MOBILE.markerX;
}

export function todayMobileIndentPx(depth: number): number {
  return depth <= 0 ? 0 : depth * TODAY_MOBILE.indent;
}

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

/** Numeric fold overhang in px (matches `todayOutline.foldOverhang`). */
export const TODAY_FOLD_OVERHANG_PX = 17;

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
