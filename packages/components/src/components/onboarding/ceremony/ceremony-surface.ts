import * as stylex from '@stylexjs/stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { themeFontWeight, themeSpace } from '../../../style/theme-scale.stylex';

/**
 * The illustrated ceremony's own look.
 *
 * The ceremony is deliberately not themed: it is a printed polaroid pile on a
 * cool-paper desk (`#f4f7f8`), so its colours are the printed ones — deep slate
 * ink, cool white paper, translucent tape — and they do not follow the app's
 * dark/light palette.
 */
export const ceremonySurface = stylex.create({
  /** The stage the whole composition stands on. */
  stage: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    paddingInline: 'clamp(20px,4vw,56px)',
    paddingBlock: 'clamp(20px,4vh,48px)',
  },
  /** The row that holds the words beside the pile. */
  row: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 'var(--gutter)',
  },
  /** The copy's column. */
  copyColumn: {
    display: 'flex',
    flexShrink: 0,
    flexDirection: 'column',
    alignItems: 'flex-start',
  },
  /** The fixed slot the sentence is centred in. */
  copySlot: { position: 'relative', width: '100%' },
  /** One copy layer, entering or leaving. */
  copyLayer: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
  },
  /** The headline. */
  headline: {
    whiteSpace: 'pre-line',
    textWrap: 'balance',
    color: 'var(--color-slate-950)',
  },
  /** The headline in the Chinese face. */
  headlineChinese: {
    maxWidth: '11em',
    fontSize: 'clamp(38px,4vw,46px)',
    fontWeight: themeFontWeight.normal,
    lineHeight: 1.18,
    letterSpacing: '-0.015em',
  },
  /** The headline in the Latin face. */
  headlineLatin: {
    maxWidth: '13ch',
    fontSize: 'clamp(40px,4.3vw,60px)',
    fontWeight: themeFontWeight.medium,
    lineHeight: 1.04,
    letterSpacing: '-0.04em',
  },
  /** The sentence under the headline. */
  description: {
    marginTop: themeSpace[5],
    maxWidth: '33ch',
    textWrap: 'pretty',
    color: 'var(--color-slate-600)',
  },
  /** The sentence in the Chinese face. */
  descriptionChinese: {
    fontSize: '19px',
    lineHeight: 1.55,
    letterSpacing: '0.01em',
  },
  /** The sentence in the Latin face. */
  descriptionLatin: {
    fontSize: text.headlineSize,
    lineHeight: 1.625,
  },
  /**
   * The control anchor under the sentence, aligned to the headline's left rule.
   * Fixed min-height reserves space for beat 4's CTA so the headline and pile
   * never shift when the primary button appears.
   */
  controlAnchor: {
    marginTop: 'clamp(18px,2.6vh,30px)',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    justifyContent: 'flex-start',
    gap: themeSpace[3.5],
    minHeight: '84px',
  },
  /** Beat progress pills, Previous/Next steppers, and quiet inline Skip. */
  controlRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: themeSpace[3],
  },
  /** Reserved CTA row on the headline's left rule (populated on beat 4 only). */
  ctaSlot: {
    display: 'flex',
    alignItems: 'center',
    minHeight: themeSpace[10],
  },
  /** The 4-beat interactive progress pill bar. */
  pillBar: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1],
  },
  pillButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    margin: 0,
    paddingBlock: themeSpace[2],
    paddingInline: '2px',
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    borderRadius: '9999px',
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': '0 0 0 2px var(--color-slate-900)',
    },
  },
  pillTrack: {
    position: 'relative',
    display: 'block',
    height: '5px',
    width: '10px',
    overflow: 'hidden',
    borderRadius: '9999px',
    backgroundColor: 'color-mix(in oklab, var(--color-slate-900) 16%, transparent)',
    transitionProperty: 'width, background-color',
    transitionDuration: '240ms',
    transitionTimingFunction: 'cubic-bezier(.22,1,.36,1)',
  },
  pillTrackActive: {
    width: '32px',
  },
  pillTrackDone: {
    backgroundColor: 'color-mix(in oklab, var(--color-slate-900) 42%, transparent)',
  },
  pillFill: {
    position: 'absolute',
    inset: 0,
    borderRadius: '9999px',
    backgroundColor: 'var(--color-slate-900)',
    transformOrigin: 'left center',
  },
  /** Quiet Previous / Next step buttons beside the pill bar. */
  stepper: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: themeSpace[1],
  },
  stepButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: themeSpace[7],
    height: themeSpace[7],
    margin: 0,
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'color-mix(in oklab, var(--color-slate-900) 12%, transparent)',
    borderRadius: '9999px',
    backgroundColor: 'color-mix(in oklab, var(--color-white) 72%, transparent)',
    color: 'var(--color-slate-700)',
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': '0 0 0 2px var(--color-slate-900)',
    },
    transitionProperty: 'background-color, border-color, color, opacity',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  stepButtonHover: {
    '@media (hover: hover)': {
      ':hover': {
        backgroundColor: 'var(--color-white)',
        borderColor: 'color-mix(in oklab, var(--color-slate-900) 24%, transparent)',
        color: 'var(--color-slate-950)',
      },
    },
  },
  stepButtonDisabled: {
    opacity: 0.32,
    cursor: 'default',
    pointerEvents: 'none',
  },
  stepGlyph: {
    width: '14px',
    height: '14px',
  },
  /** One polaroid in the pile. */
  card: {
    position: 'absolute',
    left: '50%',
    top: '50%',
    margin: 0,
    borderRadius: '8px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'color-mix(in oklab, var(--color-slate-900) 6%, transparent)',
    backgroundColor: 'var(--color-white)',
    padding: 'clamp(9px,0.9vw,14px)',
    paddingBottom: 'clamp(15px,1.7vw,26px)',
  },
  /** The masking tape across the top of a polaroid. */
  tape: {
    position: 'absolute',
    top: '-0.625rem',
    left: '50%',
    height: themeSpace[6],
    width: '38%',
    borderRadius: '2px',
    backgroundColor: 'color-mix(in oklab, #d9e8f2 70%, transparent)',
    boxShadow: '0 1px 2px rgba(15,23,42,.07)',
  },
  /** The photo window of a polaroid. */
  photo: {
    display: 'block',
    width: '100%',
    height: '100%',
    overflow: 'hidden',
    borderRadius: '3px',
    backgroundColor: '#fbfbfc',
  },
  /** The illustration inside the photo window. */
  illustration: {
    width: '100%',
    height: '100%',
    userSelect: 'none',
    objectFit: 'contain',
  },
  /** The pile the polaroids stand in. */
  stack: { position: 'relative', flexShrink: 0 },
  /** Quiet inline "Skip intro" control beside the beat stepper. */
  skip: {
    margin: 0,
    paddingInline: themeSpace[1.5],
    paddingBlock: themeSpace[1],
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: '6px',
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    fontWeight: themeFontWeight.medium,
    letterSpacing: '0.01em',
    color: 'var(--color-slate-600)',
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': '0 0 0 2px var(--color-slate-900)',
    },
    transitionProperty: 'color, background-color',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  /** The skip control under the pointer. */
  skipHover: {
    '@media (hover: hover)': {
      ':hover': {
        backgroundColor: 'color-mix(in oklab, var(--color-slate-900) 6%, transparent)',
        color: 'var(--color-slate-950)',
      },
    },
  },
});
