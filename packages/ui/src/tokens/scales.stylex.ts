import * as stylex from '@stylexjs/stylex';

export const space = stylex.defineVars({
  1: '4px',
  1.5: '6px',
  2: '8px',
  3: '12px',
  4: '16px',
  6: '24px',
  8: '32px',
});

export const radius = stylex.defineVars({
  mini: '5px',
  small: '8px',
  medium: '10px',
  large: '14px',
  full: '9999px',
});

export const corner = stylex.defineConsts({
  shape: 'squircle',
  // `radius.full` means a pill or a circle, and a squircle at that radius is a
  // superellipse instead: a 28x16 track reads as a rounded rectangle and a 16px
  // box as a squircle rather than a circle. Anything on `radius.full` takes this.
  round: 'round',
});

export const control = stylex.defineVars({
  small: '28px',
  medium: '32px',
  large: '36px',
  disabledOpacity: '0.45',
});

export const text = stylex.defineVars({
  captionSize: 'calc(var(--ui-font-size, 14px) * 11 / 14)',
  captionLeading: 'calc(var(--ui-font-size, 14px) * 16 / 14)',
  footnoteSize: 'calc(var(--ui-font-size, 14px) * 12 / 14)',
  footnoteLeading: 'calc(var(--ui-font-size, 14px) * 16 / 14)',
  subheadlineSize: 'calc(var(--ui-font-size, 14px) * 13 / 14)',
  subheadlineLeading: 'calc(var(--ui-font-size, 14px) * 18 / 14)',
  bodySize: 'var(--ui-font-size, 14px)',
  bodyLeading: 'calc(var(--ui-font-size, 14px) * 20 / 14)',
  calloutSize: 'calc(var(--ui-font-size, 14px) * 15 / 14)',
  calloutLeading: 'calc(var(--ui-font-size, 14px) * 21 / 14)',
  headlineSize: 'calc(var(--ui-font-size, 14px) * 16 / 14)',
  headlineLeading: 'calc(var(--ui-font-size, 14px) * 22 / 14)',
  titleSize: 'calc(var(--ui-font-size, 14px) * 18 / 14)',
  titleLeading: 'calc(var(--ui-font-size, 14px) * 24 / 14)',
  controlTracking: '-0.01em',
  headingTracking: '-0.015em',
});

export const duration = stylex.defineVars({
  fast: '120ms',
  regular: '180ms',
  // A drawer crosses the window; a popup rises 4px. The same duration cannot
  // serve both — 180ms over 600px reads as a snap rather than a slide — so the
  // distance a thing travels picks its step.
  slow: '320ms',
});

export const ease = stylex.defineConsts({
  standard: 'cubic-bezier(0.2, 0, 0, 1)',
});

export const z = stylex.defineConsts({
  dialogBackdrop: '70',
  dialog: '80',
  popover: '80',
  tooltip: '90',
  toast: '100',
});

/**
 * How wide a focus ring is drawn. Every family's `ringWidth` reads this, and
 * `installFocusModality` sets it to zero while the person is using a pointer:
 * `:focus-visible` also matches focus a dialog hands back after Escape, and a
 * ring there marks a control nobody navigated to. A text field keeps its own
 * width — whoever is typing needs to see where.
 */
export const focus = stylex.defineVars({
  ringWidth: '2px',
});
