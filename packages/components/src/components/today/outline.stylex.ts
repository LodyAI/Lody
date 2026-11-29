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

/** Mobile indentation per nesting level: compact and diminishing at deep levels so 375pt stays readable. */
export function todayMobileIndentPx(depth: number): number {
  if (depth <= 0) return 0;
  let total = 0;
  for (let level = 1; level <= depth; level += 1) {
    total += level <= 3 ? 16 : level <= 5 ? 12 : 10;
  }
  return total;
}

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
});

/** The scroll surface: a zoomed node without children shows its "+" while it is hovered. */
export const todaySurfaceMarker = stylex.defineMarker();
