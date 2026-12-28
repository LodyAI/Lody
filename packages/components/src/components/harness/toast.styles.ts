import * as stylex from '@stylexjs/stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { hx } from './harness.tokens.stylex';

/**
 * Bottom-right status toast for Lody Agent settings.
 *
 * Uses the harness's own floating material ladder (`hx.panel`, `hx.float`,
 * `hx.lineSoft`, machined 22px icon well) so transient saves and confirmations
 * never push settings cards around in the document flow.
 */
export const harnessToastStyles = stylex.create({
  viewport: {
    position: 'fixed',
    insetBlockEnd: {
      default: 'calc(20px + env(safe-area-inset-bottom, 0px))',
      '@media (max-width: 767px)': 'calc(16px + env(safe-area-inset-bottom, 0px))',
    },
    insetInlineEnd: {
      default: 'calc(20px + env(safe-area-inset-right, 0px))',
      '@media (max-width: 767px)': 'calc(16px + env(safe-area-inset-right, 0px))',
    },
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: '8px',
    maxWidth: 'calc(100vw - 32px)',
    // Matches `@lody/ui` `z.toast` (100), above Dialog (80) and Tooltip (90).
    zIndex: 100,
    pointerEvents: 'none',
    outlineStyle: 'none',
  },

  toast: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '9px',
    boxSizing: 'border-box',
    minHeight: '36px',
    maxWidth: 'min(320px, calc(100vw - 32px))',
    padding: '7px 12px 7px 8px',
    borderRadius: '11px',
    backgroundColor: hx.panel,
    boxShadow: `${hx.float}, inset 0 0 0 1px ${hx.lineSoft}`,
    color: hx.ink,
    fontFamily: 'var(--font-sans, ui-sans-serif, system-ui, -apple-system, sans-serif)',
    fontSize: text.subheadlineSize,
    lineHeight: 1.4,
    fontFeatureSettings: "'cv11', 'ss01', 'ss03'",
    translate: 'var(--toast-swipe-movement-x, 0) var(--toast-swipe-movement-y, 0)',
    transform: 'scale(1)',
    opacity: 1,
    pointerEvents: 'auto',
    WebkitAppRegion: 'no-drag',
    transitionProperty: 'opacity, translate, transform, box-shadow, background-color',
    transitionDuration: {
      default: '180ms',
      '@media (prefers-reduced-motion: reduce)': '120ms',
    },
    transitionTimingFunction: hx.ease,
  },
  toastWithClose: {
    paddingInlineEnd: '8px',
  },
  toastSuccess: {
    backgroundImage: `linear-gradient(90deg, color-mix(in oklab, ${hx.ok} 8%, transparent), transparent 56%)`,
    boxShadow: `${hx.float}, inset 0 0 0 1px color-mix(in oklab, ${hx.ok} 26%, ${hx.lineSoft})`,
  },
  toastWarning: {
    backgroundImage: `linear-gradient(90deg, color-mix(in oklab, ${hx.warn} 9%, transparent), transparent 56%)`,
    boxShadow: `${hx.float}, inset 0 0 0 1px color-mix(in oklab, ${hx.warn} 28%, ${hx.lineSoft})`,
  },
  toastDanger: {
    backgroundImage: `linear-gradient(90deg, color-mix(in oklab, ${hx.err} 8%, transparent), transparent 56%)`,
    boxShadow: `${hx.float}, inset 0 0 0 1px color-mix(in oklab, ${hx.err} 26%, ${hx.lineSoft})`,
  },
  toastHidden: {
    opacity: 0,
    translate: {
      default: '0 8px',
      '@media (prefers-reduced-motion: reduce)': '0 0',
    },
    transform: {
      default: 'scale(0.97)',
      '@media (prefers-reduced-motion: reduce)': 'scale(1)',
    },
  },
  toastFading: { opacity: 0 },
  toastSwiping: { transitionProperty: 'none' },

  /** The machined 22px icon well echoed from the device switcher and popover rows. */
  well: {
    width: '22px',
    height: '22px',
    flexShrink: 0,
    display: 'grid',
    placeItems: 'center',
    borderRadius: '7px',
    backgroundColor: hx.sunken,
    boxShadow: `inset 0 0 0 1px ${hx.lineSoft}`,
    color: hx.muted,
    transitionProperty: 'background-color, color, box-shadow',
    transitionDuration: '180ms',
    transitionTimingFunction: hx.ease,
  },
  wellSuccess: {
    backgroundColor: hx.okSoft,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${hx.ok} 22%, transparent)`,
    color: hx.ok,
  },
  wellWarning: {
    backgroundColor: `color-mix(in oklab, ${hx.warn} 13%, transparent)`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${hx.warn} 24%, transparent)`,
    color: hx.warn,
  },
  wellDanger: {
    backgroundColor: `color-mix(in oklab, ${hx.err} 12%, transparent)`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${hx.err} 24%, transparent)`,
    color: hx.err,
  },

  body: {
    display: 'grid',
    gap: '1px',
    minWidth: 0,
  },
  title: {
    margin: 0,
    fontWeight: 540,
    letterSpacing: text.controlTracking,
    color: hx.ink,
    whiteSpace: 'nowrap',
  },
  titleWrap: {
    whiteSpace: 'normal',
  },
  description: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: 1.4,
    color: hx.muted,
  },
  action: {
    flexShrink: 0,
    marginInlineStart: '2px',
  },
  close: {
    width: '22px',
    height: '22px',
    flexShrink: 0,
    display: 'inline-grid',
    placeItems: 'center',
    borderRadius: '6px',
    color: hx.faint,
    transitionProperty: 'background-color, color',
    transitionDuration: '140ms',
    ':hover': {
      color: hx.ink,
      backgroundColor: hx.hover,
    },
  },
});
