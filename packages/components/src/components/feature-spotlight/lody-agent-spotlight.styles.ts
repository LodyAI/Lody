import * as stylex from '@stylexjs/stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { hx } from '@/components/harness/harness.tokens.stylex';

const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

export const lodyAgentSpotlightStyles = stylex.create({
  sheet: {
    boxSizing: 'border-box',
    width: '100%',
    height: '100%',
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    paddingBlockStart: '13px',
    paddingInline: '15px',
    borderStartStartRadius: '12px',
    borderStartEndRadius: '12px',
    backgroundColor: hx.page,
    boxShadow:
      'inset 0 0.5px 0 hsl(0 0% 100% / 0.08), 0 0 0 0.5px hsl(var(--foreground) / 0.11), 0 14px 34px -14px hsl(0 0% 0% / 0.32)',
    color: hx.text,
    fontFamily: 'var(--font-sans, ui-sans-serif, system-ui, -apple-system, sans-serif)',
    fontSize: text.bodySize,
    lineHeight: 1.4,
    fontFeatureSettings: "'cv11', 'ss01', 'ss03'",
    overflow: 'hidden',
  },

  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    minHeight: '28px',
  },

  headerTitle: {
    margin: 0,
    fontSize: text.bodySize,
    fontWeight: 600,
    letterSpacing: '-0.01em',
    color: hx.ink,
  },

  headerActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
  },

  pauseBtn: {
    width: '28px',
    height: '28px',
    display: 'inline-grid',
    placeItems: 'center',
    borderRadius: '8px',
    backgroundColor: hx.panel,
    boxShadow: {
      default: `0 0 0 0.5px hsl(var(--foreground) / 0.12), 0 1px 2px hsl(0 0% 0% / 0.06)`,
      ':focus-visible': `0 0 0 2px ${hx.accent}`,
    },
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    color: hx.muted,
    cursor: 'pointer',
    transitionProperty: 'background-color, color, box-shadow',
    transitionDuration: '200ms',
    transitionTimingFunction: EASE_OUT,
    ':hover': {
      color: hx.ink,
      backgroundColor: `color-mix(in oklab, ${hx.ink} 3.5%, ${hx.panel})`,
    },
  },

  switcher: {
    height: '28px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '7px',
    padding: '0 8px 0 5px',
    borderRadius: '8px',
    backgroundColor: hx.panel,
    boxShadow: {
      default: `0 0 0 0.5px hsl(var(--foreground) / 0.12), 0 1px 2px hsl(0 0% 0% / 0.06)`,
      ':focus-visible': `0 0 0 2px ${hx.accent}`,
    },
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    color: hx.ink,
    fontSize: text.footnoteSize,
    fontWeight: 520,
    cursor: 'pointer',
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: '250ms',
    transitionTimingFunction: EASE_OUT,
    ':hover': {
      backgroundColor: `color-mix(in oklab, ${hx.ink} 3.5%, ${hx.panel})`,
    },
  },

  switcherGlyph: {
    position: 'relative',
    width: '19px',
    height: '19px',
    display: 'grid',
    placeItems: 'center',
    borderRadius: '6px',
    backgroundColor: hx.sunken,
    color: hx.muted,
  },

  dotCorner: {
    position: 'absolute',
    insetInlineEnd: '-2px',
    bottom: '-2px',
    display: 'grid',
    lineHeight: 0,
  },

  switcherChev: {
    color: hx.faint,
    flexShrink: 0,
  },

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
    gap: '2px',
    width: 'max-content',
    minWidth: '100%',
  },

  navItem: {
    position: 'relative',
    zIndex: 1,
    height: '28px',
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '0 9px',
    borderRadius: '7px',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: hx.muted,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    boxShadow: { default: 'none', ':focus-visible': `inset 0 0 0 2px ${hx.accent}` },
    transitionProperty: 'color',
    transitionDuration: '250ms',
    transitionTimingFunction: EASE_OUT,
    ':hover': { color: hx.ink },
  },

  navItemActive: {
    color: hx.ink,
  },

  panelHost: {
    position: 'relative',
    display: 'grid',
    alignItems: 'start',
    flexGrow: 1,
    minHeight: 0,
  },

  panelLayer: {
    gridArea: '1 / 1',
    minWidth: 0,
  },

  stack: {
    display: 'grid',
    gap: '8px',
  },

  card: {
    display: 'grid',
    borderRadius: '10px',
    backgroundColor: hx.panel,
    boxShadow: '0 0 0 0.5px hsl(var(--foreground) / 0.1), 0 1px 2px hsl(0 0% 0% / 0.05)',
    overflow: 'hidden',
  },

  ruled: {
    borderTopWidth: '0.5px',
    borderTopStyle: 'solid',
    borderTopColor: hx.lineSoft,
  },

  provRow: {
    display: 'grid',
    gridTemplateColumns: 'auto 1fr auto',
    alignItems: 'center',
    columnGap: '11px',
    padding: '10px 13px',
    minHeight: '52px',
    backgroundColor: hx.panel,
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: '250ms',
    transitionTimingFunction: EASE_OUT,
  },

  provConnected: {
    backgroundImage: `linear-gradient(90deg, color-mix(in oklab, ${hx.ok} 8%, transparent), transparent 45%)`,
  },

  provText: {
    minWidth: 0,
    display: 'grid',
    gap: '1px',
  },

  provTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '7px',
    fontSize: text.bodySize,
    fontWeight: 560,
    color: hx.ink,
  },

  provSub: {
    fontSize: text.footnoteSize,
    color: hx.muted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },

  provCount: {
    fontSize: text.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
    color: hx.muted,
    whiteSpace: 'nowrap',
  },

  tagOk: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    height: '20px',
    padding: '0 7px',
    borderRadius: '999px',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: hx.ok,
    backgroundColor: hx.okSoft,
    whiteSpace: 'nowrap',
  },

  settingRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    padding: '10px 13px',
    minHeight: '50px',
  },

  settingTitle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '7px',
    fontSize: text.bodySize,
    fontWeight: 550,
    color: hx.ink,
  },

  settingGlyph: {
    color: hx.muted,
    flexShrink: 0,
  },

  modelButton: {
    height: '28px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '7px',
    padding: '0 9px 0 6px',
    borderRadius: '8px',
    backgroundColor: hx.sunken,
    boxShadow: {
      default: 'inset 0 0 0 0.5px hsl(var(--foreground) / 0.12)',
      ':focus-visible': `0 0 0 2px ${hx.accent}`,
    },
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    fontSize: text.footnoteSize,
    fontWeight: 520,
    color: hx.ink,
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: '250ms',
    transitionTimingFunction: EASE_OUT,
    ':hover': {
      backgroundColor: hx.hover,
    },
  },

  autoGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))',
    gap: '8px',
  },

  autoCard: {
    position: 'relative',
    display: 'grid',
    alignContent: 'start',
    gap: '3px',
    padding: '11px 12px',
    borderRadius: '10px',
    textAlign: 'start',
    backgroundColor: hx.panel,
    boxShadow: {
      default: '0 0 0 0.5px hsl(var(--foreground) / 0.1), 0 1px 2px hsl(0 0% 0% / 0.05)',
      ':focus-visible': `0 0 0 2px ${hx.accent}`,
    },
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
    cursor: 'pointer',
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: '250ms',
    transitionTimingFunction: EASE_OUT,
    ':hover': {
      backgroundColor: `color-mix(in oklab, ${hx.ink} 2.5%, ${hx.panel})`,
    },
  },

  autoCardActive: {
    backgroundImage: `linear-gradient(180deg, color-mix(in oklab, ${hx.accent} 7%, ${hx.panel}), ${hx.panel})`,
  },

  autoRing: {
    position: 'absolute',
    inset: 0,
    borderRadius: 'inherit',
    boxShadow: '0 0 0 1px hsl(var(--primary))',
    pointerEvents: 'none',
  },

  autoGates: {
    display: 'flex',
    gap: '3px',
    marginBlockEnd: '6px',
  },

  autoGate: {
    width: '12px',
    height: '15px',
    borderRadius: '3.5px',
    backgroundColor: hx.sunken,
    boxShadow: `inset 0 0 0 0.5px ${hx.line}`,
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: '250ms',
    transitionTimingFunction: EASE_OUT,
  },

  autoGateGuarded: {
    backgroundColor: `color-mix(in oklab, ${hx.warn} 20%, ${hx.panel})`,
    boxShadow: `inset 0 0 0 0.5px color-mix(in oklab, ${hx.warn} 65%, transparent)`,
  },

  autoGateOpen: {
    backgroundColor: hx.ok,
    boxShadow: 'inset 0 0.5px 0 rgb(255 255 255 / 0.28)',
  },

  autoTitle: {
    fontSize: text.bodySize,
    fontWeight: 580,
    color: hx.ink,
  },

  autoCaption: {
    fontSize: text.footnoteSize,
    lineHeight: 1.38,
    color: hx.muted,
  },

  twoColGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))',
    gap: '8px',
  },

  miniCard: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    padding: '11px 12px',
    borderRadius: '10px',
    backgroundColor: hx.panel,
    boxShadow: {
      default: '0 0 0 0.5px hsl(var(--foreground) / 0.1), 0 1px 2px hsl(0 0% 0% / 0.05)',
      ':focus-visible': `0 0 0 2px ${hx.accent}`,
    },
    outline: { default: 'none', ':focus-visible': '2px solid transparent' },
  },

  miniCardLead: {
    display: 'flex',
    alignItems: 'center',
    gap: '9px',
    minWidth: 0,
  },

  miniCardGlyph: {
    width: '28px',
    height: '28px',
    flexShrink: 0,
    display: 'grid',
    placeItems: 'center',
    borderRadius: '7px',
    backgroundColor: hx.sunken,
    boxShadow: 'inset 0 0 0 0.5px hsl(var(--foreground) / 0.1)',
    color: hx.ink,
  },
});
