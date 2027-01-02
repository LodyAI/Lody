import * as stylex from '@stylexjs/stylex';

/** A list or sidebar row whose quiet controls show while the pointer is on it. */
export const explorerRowMarker = stylex.defineMarker();

/** Icon colours, which belong to the glyph as a file icon's do, not to a text role. */
export const explorerIcon = stylex.defineConsts({
  star: 'hsl(42 93% 50%)',
});
