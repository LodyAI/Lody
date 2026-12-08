import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius } from '@lody/ui/tokens/scales.stylex';

const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

export const spotlightDialogStyles = stylex.create({
  panel: {
    overflow: 'hidden',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
  },

  stage: {
    position: 'relative',
    width: '100%',
    overflow: 'hidden',
    isolation: 'isolate',
    userSelect: 'none',
    backgroundColor: colors.elevatedBackground,
  },

  /**
   * Ambient top wash derived strictly from Lody's active theme palette
   * (`--primary` + `--foreground` mixed in OKLab into `elevatedBackground`),
   * so Light gets a quiet cool-blue architectural light and Dark Vesper gets
   * a warm obsidian-amber studio falloff, with zero hard seam at the bottom.
   */
  stageBackdrop: {
    position: 'absolute',
    inset: 0,
    zIndex: 0,
    pointerEvents: 'none',
    backgroundImage: [
      'radial-gradient(95% 78% at 20% 0%, color-mix(in oklab, hsl(var(--primary)) 15%, transparent) 0%, transparent 68%)',
      'radial-gradient(85% 70% at 84% 4%, color-mix(in oklab, hsl(var(--status-success)) 8%, transparent) 0%, transparent 64%)',
      `linear-gradient(180deg, color-mix(in oklab, hsl(var(--foreground)) 5%, ${colors.elevatedBackground}) 0%, ${colors.elevatedBackground} 90%)`,
    ].join(', '),
  },

  /** Lody's signature 20px guided dot field (`shell.emptyGrid` family), masked softly from top center. */
  stageGrid: {
    position: 'absolute',
    inset: 0,
    zIndex: 1,
    pointerEvents: 'none',
    backgroundImage:
      'radial-gradient(color-mix(in oklab, hsl(var(--foreground)) 13%, transparent) 0.85px, transparent 0.85px)',
    backgroundSize: '20px 20px',
    backgroundPosition: 'center top',
    maskImage: 'radial-gradient(ellipse 78% 66% at 50% 18%, #000 0%, transparent 78%)',
  },

  stageViewport: {
    position: 'relative',
    zIndex: 2,
    width: '100%',
    height: '100%',
    boxSizing: 'border-box',
    paddingBlockStart: '36px',
    paddingInline: '24px',
  },

  /**
   * Progressive bottom dissolve melting the 1:1 product surface straight into
   * `colors.elevatedBackground` — eliminating any horizontal divider rule.
   */
  stageMelt: {
    position: 'absolute',
    insetInline: 0,
    insetBlockEnd: 0,
    height: '96px',
    zIndex: 4,
    pointerEvents: 'none',
    backgroundImage: `linear-gradient(180deg, transparent 0%, color-mix(in oklab, ${colors.elevatedBackground} 58%, transparent) 42%, color-mix(in oklab, ${colors.elevatedBackground} 94%, transparent) 74%, ${colors.elevatedBackground} 90%, ${colors.elevatedBackground} 100%)`,
  },

  close: {
    position: 'absolute',
    insetBlockStart: '8px',
    insetInlineEnd: '8px',
    zIndex: 6,
  },

  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: '18px',
    paddingBlockStart: '16px',
    paddingBlockEnd: '24px',
    paddingInline: '24px',
    backgroundColor: colors.elevatedBackground,
  },

  copy: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },

  title: {
    margin: 0,
    paddingInlineEnd: 0,
    fontSize: '18px',
    lineHeight: '24px',
    fontWeight: 600,
    letterSpacing: '-0.015em',
    color: colors.label,
  },

  description: {
    margin: 0,
    maxWidth: '48ch',
    fontSize: '13.5px',
    lineHeight: 1.58,
    fontWeight: 400,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },

  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: '8px',
  },

  fadeTransition: {
    transitionProperty: 'opacity, transform',
    transitionDuration: '250ms',
    transitionTimingFunction: EASE_OUT,
  },
});
