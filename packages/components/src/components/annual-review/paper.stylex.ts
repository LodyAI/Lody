import * as stylex from '@stylexjs/stylex';

/**
 * The paper the whole page is painted on. It does not follow the app theme's
 * greys: warm paper by day, a dark mineral sheet by night.
 */
export const paper = stylex.defineVars({
  ink: '#26221d',
  softInk: '#6b6358',
  faintInk: '#8a8073',
  /** Ink, for the drops of the tokens. */
  indigo: '#3a549c',
  ground: '#f6f3eb',
  sheet: '#fffdf7',
  /** The painting's own sheet, and what fades behind words that lie on paint. */
  leaf: '#f8f4ea',
  card: '0 0 0 .5px rgb(38 34 29/.1),0 1px 2px rgb(38 34 29/.06),0 14px 30px -14px rgb(38 34 29/.22)',
  lift: '0 0 0 .5px rgb(38 34 29/.08),0 2px 6px -2px rgb(38 34 29/.1),0 34px 64px -22px rgb(38 34 29/.38)',
  /** Short enough to end inside the margin around the finished painting. */
  rest: '0 0 0 .5px rgb(38 34 29/.08),0 2px 5px -2px rgb(38 34 29/.12),0 14px 24px -12px rgb(38 34 29/.3)',
  wake: 'rgb(255 255 255/.75)',
  wordShade: 'none',
  brandLight: 'none',
});

export const nightPaper = stylex.createTheme(paper, {
  ink: '#ece5d8',
  softInk: '#a9a294',
  faintInk: '#8b8578',
  indigo: '#8eaeea',
  ground: '#10151f',
  sheet: '#1a212d',
  leaf: '#111a2b',
  card: '0 0 0 .5px rgb(255 255 255/.08),0 1px 2px rgb(0 0 0/.4),0 14px 30px -14px rgb(0 0 0/.6)',
  lift: '0 0 0 .5px rgb(255 255 255/.1),0 34px 64px -18px rgb(0 0 0/.75)',
  rest: '0 0 0 .5px rgb(255 255 255/.1),0 14px 24px -12px rgb(0 0 0/.7)',
  wake: 'rgb(214 226 240/.5)',
  wordShade: '0 1px 3px rgb(8 14 28/.6),0 2px 24px rgb(8 14 28/.8)',
  brandLight: 'brightness(1.2)',
});
