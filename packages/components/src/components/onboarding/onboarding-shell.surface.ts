import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { themeFontWeight, themeSpace } from '../../style/theme-scale.stylex';

const GRID_LINE = `color-mix(in oklab, ${colors.label} 4.5%, transparent)`;
const STAGE_CENTER = `color-mix(in oklab, ${colors.elevatedBackground} 94%, transparent)`;
const STAGE_MID = `color-mix(in oklab, ${colors.secondaryBackground} 78%, transparent)`;
const STAGE_EDGE = `color-mix(in oklab, ${colors.secondaryBackground}, ${colors.label} 4.5%)`;

/**
 * The onboarding stage: the product's window on one side, the configuration
 * form on the other.
 *
 * Uses `@lody/ui` semantic tokens so both Light and Dark themes (including
 * ThemeScreen's live mode switch) keep crisp ink and surface contrast.
 */
export const onboardingShellSurface = stylex.create({
  /** The stage the whole flow stands on. */
  stage: {
    position: 'absolute',
    inset: 0,
    isolation: 'isolate',
    overflow: 'hidden',
    backgroundColor: colors.background,
    color: colors.label,
  },
  /** Subtle architectural 44px grid and neutral depth wash behind the stage. */
  gridBackdrop: {
    position: 'absolute',
    inset: 0,
    backgroundImage: `linear-gradient(${GRID_LINE} 1px, transparent 1px), linear-gradient(90deg, ${GRID_LINE} 1px, transparent 1px), radial-gradient(circle at 52% 42%, ${STAGE_CENTER}, ${STAGE_MID} 58%, ${STAGE_EDGE})`,
    backgroundSize: '44px 44px, 44px 44px, 100% 100%',
  },
  /**
   * The product's window, behind the form.
   *
   * Below the two-column breakpoint the centred form overlaps the product and
   * the close-up frames an empty patch of the window, so the preview steps out
   * entirely. Opacity (not unmount) is what flips, keeping the camera mounted
   * and letting the existing 700ms fade carry the transition both ways.
   */
  camera: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    overflow: 'clip',
    transitionProperty: 'opacity',
    transitionDuration: '700ms',
    transitionTimingFunction: 'var(--ease-out)',
    /**
     * The step's own dimming. It travels as a custom property, so the
     * compact rule below can still take the camera out of the way.
     */
    opacity: 'var(--onboarding-camera-opacity)',
    '@media (width < 1080px)': { opacity: 0 },
  },
  /** The veil drawn over the product, so the form reads first. */
  veil: {
    position: 'absolute',
    inset: 0,
    zIndex: 1,
    pointerEvents: 'none',
    backdropFilter: 'blur(40px)',
  },
  veilLeft: {
    backgroundImage: `linear-gradient(90deg, color-mix(in oklab, ${colors.background} 76%, transparent) 0%, color-mix(in oklab, ${colors.background} 52%, transparent) 32%, color-mix(in oklab, ${colors.background} 16%, transparent) 52%, transparent 72%)`,
  },
  veilRight: {
    backgroundImage: `linear-gradient(270deg, color-mix(in oklab, ${colors.background} 76%, transparent) 0%, color-mix(in oklab, ${colors.background} 52%, transparent) 32%, color-mix(in oklab, ${colors.background} 16%, transparent) 52%, transparent 72%)`,
  },
  veilCentre: {
    backgroundImage: `radial-gradient(ellipse at center, color-mix(in oklab, ${colors.background} 68%, transparent) 0%, color-mix(in oklab, ${colors.background} 28%, transparent) 54%, transparent 78%)`,
  },
  /** The form's own column. */
  form: {
    position: 'absolute',
    zIndex: 10,
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    pointerEvents: 'auto',
    willChange: 'transform',
  },
  /**
   * Below the two-column breakpoint the form moves to the centre and the
   * product becomes a quiet full-stage context layer.
   */
  formCompact: {
    '@media (width < 1080px)': {
      left: 'calc(50% - min(310px,43%)) !important',
      top: '9% !important',
      bottom: '7% !important',
      width: 'min(620px,86%) !important',
    },
  },
  /** The scroll region the form's content lives in. */
  scroller: {
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    flexGrow: 1,
    overflowY: 'auto',
    marginInline: `-${themeSpace[1]}`,
    paddingInline: themeSpace[1],
    paddingBottom: themeSpace[4],
  },
  /** The content column inside the scroller. */
  column: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[5],
    marginBlock: 'auto',
    paddingBlock: themeSpace[2],
  },
  /** Step progress header pairing the segmented bar with the step counter. */
  progressHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
  },
  progressTrack: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  progressSegment: {
    width: '22px',
    height: '3px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    transitionProperty: 'background-color, width',
    transitionDuration: {
      default: duration.regular,
      '@media (prefers-reduced-motion: reduce)': '0ms',
    },
    transitionTimingFunction: ease.standard,
  },
  progressSegmentCompleted: {
    backgroundColor: `color-mix(in oklab, ${colors.label} 40%, transparent)`,
  },
  progressSegmentCurrent: {
    width: '30px',
    backgroundColor: colors.label,
  },
  progressSegmentUpcoming: {
    backgroundColor: `color-mix(in oklab, ${colors.label} 13%, transparent)`,
  },
  /** The step counter above the title. */
  eyebrow: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: themeFontWeight.medium,
    letterSpacing: '0.02em',
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  /** The page's title. */
  title: {
    fontSize: '31px',
    fontWeight: themeFontWeight.semibold,
    lineHeight: 1.25,
    letterSpacing: '-0.025em',
    textWrap: 'balance',
    color: colors.label,
  },
  /** The sentence under the title. */
  description: {
    maxWidth: '40ch',
    fontSize: text.calloutSize,
    lineHeight: 1.625,
    textWrap: 'pretty',
    color: colors.secondaryLabel,
  },
  /** The slot the form's own fields live in. */
  content: { minHeight: 0 },
  /** The action row under the form. */
  actions: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: themeSpace[2.5],
    paddingTop: themeSpace[6],
  },
  /** Split actions when Back is present: Back anchored left, Skip/Next anchored right. */
  actionsSplit: {
    justifyContent: 'space-between',
  },
  /** A glyph at 16px. */
  glyph: { width: themeSpace[4], height: themeSpace[4] },
});
