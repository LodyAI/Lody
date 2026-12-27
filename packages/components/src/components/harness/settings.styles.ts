import * as stylex from '@stylexjs/stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { hx } from './harness.tokens.stylex';

/**
 * The page frame the harness lives in: its tab row, a section's heading, and
 * the cards a device is drawn as. Ported from the design source; the pane's
 * own overrides — one column, no side padding, a tab row instead of a sidebar
 * — are stated here as the only layout.
 */
export const settingsStyles = stylex.create({
  page: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gap: '18px',
    paddingBlockEnd: '40px',
    minWidth: 0,
  },
  /**
   * The strip scrolls as a whole, and the strip itself never clips: the
   * selection pill is absolutely positioned, so a clipping scroller would cut
   * it — and drag the row sideways — whenever the active tab is the last one.
   */
  nav: {
    minWidth: 0,
    overflowX: 'auto',
    overflowY: 'hidden',
    scrollbarWidth: 'thin',
    paddingBlockEnd: '2px',
  },
  tabs: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: '1px',
    width: 'max-content',
    minWidth: '100%',
  },
  navItem: {
    position: 'relative',
    // Every tab stands above the travelling pill, as the source states: the
    // pill is painted first, and a tab's glyph and word must not be behind it.
    zIndex: 1,
    height: '32px',
    flexShrink: 0,
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '0 10px',
    borderRadius: '8px',
    textAlign: 'start',
    color: hx.muted,
    fontWeight: 500,
    transitionProperty: 'color',
    transitionDuration: '0.15s',
    whiteSpace: 'nowrap',
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    boxShadow: { default: 'none', ':focus-visible': `inset 0 0 0 2px ${hx.accent}` },
    ':hover': { color: hx.ink },
  },
  navItemActive: { color: hx.ink },
  /** Everything in a tab rides above the travelling pill. */
  navItemLayer: { position: 'relative' },
  navCount: {
    marginInlineStart: 'auto',
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
    color: hx.faint,
  },

  main: { display: 'grid', gap: '16px', minWidth: 0 },

  section: { display: 'grid', gap: '14px' },
  sectionHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '16px',
    flexWrap: 'wrap',
    paddingInline: '2px',
  },
  sectionTitle: {
    margin: 0,
    fontSize: text.headlineSize,
    fontWeight: 610,
    letterSpacing: text.headingTracking,
    color: hx.ink,
  },
  sectionHint: { marginTop: '2px', fontSize: text.footnoteSize, lineHeight: 1.45, color: hx.muted },
  sectionHintEmphasis: { fontWeight: 560, color: hx.ink },

  devices: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))',
    gap: '12px',
  },
  device: {
    display: 'grid',
    alignContent: 'start',
    gap: '4px',
    padding: '16px',
    borderRadius: hx.rLg,
    backgroundColor: hx.panel,
    boxShadow: `${hx.card}, 0 0 0 1px ${hx.lineSoft}`,
    transitionProperty: 'box-shadow, background-color',
    transitionDuration: '0.16s',
    transitionTimingFunction: hx.ease,
  },
  deviceInteractive: {
    cursor: 'pointer',
    ':hover': {
      boxShadow: `${hx.card}, 0 0 0 1px color-mix(in oklab, ${hx.ink} 20%, transparent)`,
    },
  },
  deviceActive: {
    backgroundImage: `linear-gradient(180deg, color-mix(in oklab, ${hx.accent} 6%, ${hx.panel}), ${hx.panel})`,
    boxShadow: `${hx.selected}, 0 12px 28px -14px rgb(0 0 0 / 0.25)`,
  },
  deviceTop: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    marginBlockEnd: '10px',
  },
  deviceGlyph: {
    width: '48px',
    height: '48px',
    display: 'grid',
    placeItems: 'center',
    borderRadius: '13px',
    color: hx.ink,
    backgroundImage: `linear-gradient(180deg, ${hx.panel}, ${hx.sunken})`,
    boxShadow: `${hx.highlight}, 0 0 0 1px ${hx.line}, 0 2px 6px -2px rgb(0 0 0 / 0.08)`,
  },
  deviceName: {
    margin: '0 -6px',
    padding: '2px 6px',
    borderWidth: 0,
    borderRadius: '6px',
    fontFamily: 'inherit',
    fontSize: text.calloutSize,
    fontWeight: 600,
    color: hx.ink,
    backgroundColor: {
      default: 'transparent',
      ':hover': hx.hover,
      ':focus-visible': hx.panel,
    },
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 1px ${hx.accent}, 0 0 0 4px ${hx.accentSoft}`,
    },
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    transitionProperty: 'box-shadow, background',
    transitionDuration: '0.15s',
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  deviceNameInput: {
    fontSize: { default: text.calloutSize, '@media (max-width: 639px)': text.headlineSize },
  },
  /** The name drawn as a button that enters rename mode. */
  deviceNameButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    textAlign: 'start',
    cursor: 'text',
  },
  deviceRenameIcon: {
    color: hx.faint,
    opacity: 0.65,
    flexShrink: 0,
  },

  deviceMeta: {
    display: 'flex',
    alignItems: 'center',
    gap: '7px',
    fontFamily: 'var(--font-mono, ui-monospace, "SF Mono", Menlo, monospace)',
    fontSize: text.captionSize,
    color: hx.muted,
  },
  deviceMetaDot: {
    display: 'inline-grid',
    placeItems: 'center',
    lineHeight: 0,
  },
  deviceFacts: {
    display: 'grid',
    gap: '5px',
    marginBlock: '12px 4px',
    paddingBlockStart: '12px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: hx.lineSoft,
  },
  deviceFact: { display: 'flex', justifyContent: 'space-between', fontSize: text.footnoteSize },
  deviceFactLabel: { color: hx.faint },
  deviceFactValue: { color: hx.text },
  deviceFoot: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: '6px',
    minHeight: '28px',
    marginBlockStart: '6px',
    fontSize: text.footnoteSize,
    color: hx.muted,
  },
  deviceFootText: { marginInlineEnd: 'auto' },
  deviceAddHint: { fontSize: text.footnoteSize, color: hx.faint },
});
