import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpDown,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleDot,
  ExternalLink,
  FileText,
  GitPullRequest,
  Inbox,
  Layers,
  ListChecks,
  MessageSquareText,
  RotateCcw,
  Send,
  Settings,
  SkipForward,
  Sparkles,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import {
  lodyQueries,
  useLody,
  useLodyQuery,
  useMutation,
  useQuery,
  type MachineRef,
  type ProjectRef,
  type ScreenProps,
  type SessionRef,
  type WorkspaceMemberSummary,
} from '@lody/plugin-sdk/client';
import { Alert } from '@lody/ui/alert';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Collapsible } from '@lody/ui/collapsible';
import { Input } from '@lody/ui/input';
import { Kbd } from '@lody/ui/kbd';
import { Menu } from '@lody/ui/menu';
import { ScrollArea } from '@lody/ui/scroll-area';
import { Select } from '@lody/ui/select';
import { Spinner } from '@lody/ui/spinner';
import { Tabs } from '@lody/ui/tabs';
import { colors, shadow, sheen } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  renderIntakePrompt,
  renderTriagePrompt,
  type TriageActionPreset,
  type TriageCard,
  type TriageSettings,
  type TriageSortBy,
  type TriageSourceKind,
} from '@lody/shared/plugins/feedback-triage';
import { SkillMarkdownFallback } from '../../../components/settings/skill-markdown';
import { getFeedbackTriageCopy, getTriageSortOptions, type FeedbackTriageCopy } from './copy';
import {
  applyCardActionDescriptor,
  deleteCardDescriptor,
  getDeckDescriptor,
  triageMachineInstallations,
} from './descriptors';

type DeckTab = 'pending' | 'dispatched' | 'skipped' | 'all';
type SourceFilter = 'all' | TriageSourceKind;

const SWIPE_THRESHOLD_PX = 96;
const SWIPE_LOCK_PX = 14;
const FLY_OUT_MS = 220;
const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';

const cardPromote = stylex.keyframes({
  '0%': {
    opacity: 0.72,
    transform: 'translate3d(10px, -9px, 0) scale(0.968)',
  },
  '65%': {
    opacity: 1,
    transform: 'translate3d(0, 0, 0) scale(1.006)',
  },
  '100%': {
    opacity: 1,
    transform: 'translate3d(0, 0, 0) scale(1)',
  },
});

const p0Pulse = stylex.keyframes({
  '0%': {
    boxShadow: `0 0 0 0 color-mix(in oklab, transparent, ${colors.destructive} 70%)`,
  },
  '70%': {
    boxShadow: `0 0 0 6px color-mix(in oklab, transparent, ${colors.destructive} 0%)`,
  },
  '100%': {
    boxShadow: `0 0 0 0 color-mix(in oklab, transparent, ${colors.destructive} 0%)`,
  },
});

const ambientBreathe = stylex.keyframes({
  '0%': { transform: 'translate3d(0, 0, 0) scale(1)' },
  '50%': { transform: 'translate3d(0, -10px, 0) scale(1.06)' },
  '100%': { transform: 'translate3d(0, 0, 0) scale(1)' },
});

const shimmerSweep = stylex.keyframes({
  '0%': { backgroundPositionX: '200%' },
  '100%': { backgroundPositionX: '-100%' },
});

const listEnter = stylex.keyframes({
  '0%': { opacity: 0, transform: 'translateY(8px)' },
  '100%': { opacity: 1, transform: 'translateY(0)' },
});

const styles = stylex.create({
  page: {
    position: 'relative',
    height: '100%',
    width: '100%',
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: colors.background,
    color: colors.label,
    minHeight: 0,
    overflow: 'hidden',
  },
  topBar: {
    position: 'relative',
    zIndex: 10,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[6],
    paddingBlock: space[2],
    minHeight: '54px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: `color-mix(in oklab, ${colors.raisedBackground} 82%, transparent)`,
    backgroundImage: sheen.raised,
    backdropFilter: 'blur(18px)',
    flexShrink: 0,
  },
  topBarGroup: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  topBarRight: {
    display: 'flex',
    flexWrap: 'nowrap',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
  },
  compactSelectTrigger: {
    width: 'auto',
    minWidth: '110px',
    flexShrink: 0,
  },
  intakeCtaButton: {
    borderColor: `color-mix(in oklab, transparent, ${colors.accent} 34%)`,
    backgroundColor: {
      default: `color-mix(in oklab, ${colors.accent} 10%, ${colors.raisedBackground})`,
      ':hover': `color-mix(in oklab, ${colors.accent} 18%, ${colors.raisedBackground})`,
    },
  },
  titleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    marginRight: space[1],
  },
  brandMark: {
    width: '28px',
    height: '28px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.accent,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 14%)`,
    backgroundImage: sheen.raised,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, transparent, ${colors.accent} 26%), ${shadow.card}`,
    flexShrink: 0,
  },
  pageTitle: {
    margin: 0,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    letterSpacing: text.headingTracking,
    color: colors.label,
  },
  sourceTray: {
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1],
    padding: '3px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
    boxShadow: shadow.inset,
  },
  sourcePill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    height: '24px',
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    },
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
    },
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    transitionProperty: 'background-color, color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  sourcePillActive: {
    backgroundColor: colors.trayRaised,
    backgroundImage: sheen.raised,
    color: colors.label,
    boxShadow: shadow.raised,
  },
  errorBanner: {
    position: 'relative',
    zIndex: 10,
    paddingInline: space[6],
    paddingTop: space[3],
    flexShrink: 0,
  },
  stageViewport: {
    position: 'relative',
    flex: '1 1 0%',
    minHeight: 0,
    width: '100%',
    overflow: 'hidden',
  },
  stageDotGrid: {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
    backgroundImage: `radial-gradient(circle, color-mix(in oklab, transparent, ${colors.label} 10%) 1px, transparent 1px)`,
    backgroundSize: '24px 24px',
    maskImage: 'radial-gradient(ellipse 72% 68% at 50% 48%, black 18%, transparent 82%)',
    WebkitMaskImage: 'radial-gradient(ellipse 72% 68% at 50% 48%, black 18%, transparent 82%)',
    opacity: 0.55,
  },
  ambientLayer: {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
    overflow: 'hidden',
  },
  ambientOrbLeft: {
    position: 'absolute',
    left: '8%',
    top: '10%',
    width: '480px',
    height: '480px',
    borderRadius: radius.full,
    backgroundImage: `radial-gradient(circle, color-mix(in oklab, transparent, ${colors.destructive} 38%) 0%, color-mix(in oklab, transparent, ${colors.destructive} 12%) 38%, transparent 72%)`,
    filter: 'blur(72px)',
    transitionProperty: 'opacity, transform',
    transitionDuration: duration.regular,
    transitionTimingFunction: ease.standard,
  },
  ambientOrbRight: {
    position: 'absolute',
    right: '8%',
    top: '8%',
    width: '520px',
    height: '520px',
    borderRadius: radius.full,
    backgroundImage: `radial-gradient(circle, color-mix(in oklab, transparent, ${colors.accent} 36%) 0%, color-mix(in oklab, transparent, ${colors.accent} 12%) 40%, transparent 72%)`,
    filter: 'blur(76px)',
    animationName: { default: ambientBreathe, [REDUCED_MOTION]: 'none' },
    animationDuration: '10s',
    animationIterationCount: 'infinite',
    animationTimingFunction: 'ease-in-out',
    transitionProperty: 'opacity',
    transitionDuration: duration.regular,
    transitionTimingFunction: ease.standard,
  },
  ambientOrbCenter: {
    position: 'absolute',
    left: '50%',
    bottom: '-140px',
    width: '640px',
    height: '320px',
    marginLeft: '-320px',
    borderRadius: radius.full,
    backgroundImage: `radial-gradient(circle, color-mix(in oklab, transparent, ${colors.accent} 18%) 0%, transparent 72%)`,
    filter: 'blur(80px)',
    opacity: 0.45,
  },
  stageScroll: {
    position: 'relative',
    zIndex: 2,
    height: '100%',
    width: '100%',
  },
  deckStage: {
    boxSizing: 'border-box',
    width: '100%',
    minHeight: 'calc(100vh - 56px)',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[4],
    paddingInline: space[6],
    paddingTop: space[6],
    paddingBottom: space[4],
  },
  deckArena: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[8],
    width: '100%',
    maxWidth: '980px',
    paddingTop: space[6],
  },
  sideCueButton: {
    display: { default: 'none', '@media (min-width: 820px)': 'flex' },
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    width: '92px',
    flexShrink: 0,
    paddingBlock: space[2],
    paddingInline: space[1],
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    cursor: 'pointer',
    transitionProperty: 'color, transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  sideCueOrb: {
    width: '56px',
    height: '56px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.label} 12%, ${colors.separator})`,
    backgroundColor: `color-mix(in oklab, ${colors.raisedBackground} 90%, transparent)`,
    backgroundImage: sheen.raised,
    backdropFilter: 'blur(12px)',
    boxShadow: shadow.popover,
    transitionProperty: 'background-color, border-color, color, box-shadow, transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  sideCueOrbLeftHover: {
    borderColor: {
      default: colors.separator,
      ':hover': `color-mix(in oklab, transparent, ${colors.destructive} 46%)`,
    },
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.destructive,
    },
    backgroundColor: {
      default: `color-mix(in oklab, ${colors.raisedBackground} 88%, transparent)`,
      ':hover': `color-mix(in oklab, ${colors.destructive} 12%, ${colors.raisedBackground})`,
    },
    transform: {
      default: 'scale(1)',
      ':hover': 'scale(1.07) translateX(-2px)',
    },
  },
  sideCueOrbRightHover: {
    borderColor: {
      default: colors.separator,
      ':hover': `color-mix(in oklab, transparent, ${colors.accent} 52%)`,
    },
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.accent,
    },
    backgroundColor: {
      default: `color-mix(in oklab, ${colors.raisedBackground} 88%, transparent)`,
      ':hover': `color-mix(in oklab, ${colors.accent} 14%, ${colors.raisedBackground})`,
    },
    transform: {
      default: 'scale(1)',
      ':hover': 'scale(1.07) translateX(2px)',
    },
  },
  sideCueOrbActiveLeft: {
    color: colors.destructive,
    borderColor: `color-mix(in oklab, transparent, ${colors.destructive} 62%)`,
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 18%, ${colors.raisedBackground})`,
    boxShadow: `0 0 28px -2px color-mix(in oklab, transparent, ${colors.destructive} 45%), ${shadow.medium}`,
  },
  sideCueOrbActiveRight: {
    color: colors.accent,
    borderColor: `color-mix(in oklab, transparent, ${colors.accent} 65%)`,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 18%, ${colors.raisedBackground})`,
    boxShadow: `0 0 28px -2px color-mix(in oklab, transparent, ${colors.accent} 48%), ${shadow.medium}`,
  },
  sideCueMeta: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[1],
    maxWidth: '100%',
  },
  sideCueLabel: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
    textAlign: 'center',
    maxWidth: '88px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  cardStack: {
    position: 'relative',
    width: '100%',
    maxWidth: '620px',
    height: 'min(520px, calc(100vh - 270px))',
    minHeight: '360px',
  },
  deckCardBack2: {
    position: 'absolute',
    inset: 0,
    zIndex: 1,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.label} 10%, ${colors.separator})`,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.medium,
    overflow: 'hidden',
    pointerEvents: 'none',
    transformOrigin: 'center center',
    display: 'flex',
    flexDirection: 'column',
  },
  deckCardBack1: {
    position: 'absolute',
    inset: 0,
    zIndex: 2,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.label} 14%, ${colors.separator})`,
    backgroundColor: colors.raisedBackground,
    backgroundImage: sheen.raised,
    boxShadow: shadow.popover,
    overflow: 'hidden',
    pointerEvents: 'none',
    transformOrigin: 'center center',
    display: 'flex',
    flexDirection: 'column',
  },
  backCardTransition: {
    transitionProperty: 'transform, opacity',
    transitionDuration: duration.slow,
    transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
  },
  peekHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[4],
    paddingBlock: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    opacity: 0.7,
  },
  peekTitle: {
    margin: 0,
    paddingInline: space[4],
    paddingTop: space[3],
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    opacity: 0.65,
  },
  deckCardFront: {
    position: 'relative',
    zIndex: 3,
    height: '100%',
    width: '100%',
    display: 'flex',
    flexDirection: 'column',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.label} 12%, ${colors.separator})`,
    backgroundColor: colors.raisedBackground,
    backgroundImage: sheen.raised,
    boxShadow: shadow.large,
    overflow: 'hidden',
    touchAction: 'pan-y',
    userSelect: 'none',
    willChange: 'transform',
  },
  deckCardEnter: {
    animationName: { default: cardPromote, [REDUCED_MOTION]: 'none' },
    animationDuration: '300ms',
    animationTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
  },
  deckCardDragging: {
    cursor: 'grabbing',
  },
  deckCardIdle: {
    cursor: 'grab',
    transitionProperty: 'transform, opacity, border-color, box-shadow',
    transitionDuration: duration.regular,
    transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
  },
  spotlightLayer: {
    position: 'absolute',
    inset: 0,
    zIndex: 4,
    pointerEvents: 'none',
    opacity: 0,
    backgroundImage: `radial-gradient(400px circle at var(--triage-spot-x, 50%) var(--triage-spot-y, 0%), color-mix(in oklab, transparent, ${colors.accent} 10%), transparent 66%)`,
    transitionProperty: 'opacity',
    transitionDuration: duration.regular,
    transitionTimingFunction: ease.standard,
  },
  cardTopAccentBar: {
    height: '3px',
    width: '100%',
    flexShrink: 0,
    backgroundSize: '200% 100%',
  },
  accentBarP0: {
    backgroundImage: `linear-gradient(90deg, ${colors.destructive}, ${colors.warning}, ${colors.destructive})`,
    animationName: { default: shimmerSweep, [REDUCED_MOTION]: 'none' },
    animationDuration: '3.6s',
    animationIterationCount: 'infinite',
    animationTimingFunction: 'linear',
  },
  accentBarP1: {
    backgroundImage: `linear-gradient(90deg, ${colors.warning}, ${colors.accent})`,
  },
  accentBarPr: {
    backgroundImage: `linear-gradient(90deg, ${colors.accent}, ${colors.success})`,
  },
  accentBarIssue: {
    backgroundImage: `linear-gradient(90deg, ${colors.accent}, color-mix(in oklab, ${colors.accent} 45%, ${colors.warning}))`,
  },
  accentBarMcp: {
    backgroundImage: `linear-gradient(90deg, ${colors.accent}, color-mix(in oklab, ${colors.accent} 50%, ${colors.label}))`,
  },
  stampOverlay: {
    position: 'absolute',
    top: space[6],
    zIndex: 6,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingBlock: space[1.5],
    paddingInline: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    borderWidth: '2px',
    borderStyle: 'solid',
    backdropFilter: 'blur(10px)',
    fontSize: text.calloutSize,
    lineHeight: text.calloutLeading,
    fontWeight: 700,
    letterSpacing: '0.05em',
    textTransform: 'uppercase',
    pointerEvents: 'none',
    boxShadow: shadow.medium,
  },
  stampLeft: {
    right: space[6],
    color: colors.destructive,
    borderColor: colors.destructive,
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 18%, ${colors.raisedBackground})`,
  },
  stampRight: {
    left: space[6],
    color: colors.accent,
    borderColor: colors.accent,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 18%, ${colors.raisedBackground})`,
  },
  cardHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[4],
    paddingTop: space[3],
    paddingBottom: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 2%)`,
    flexShrink: 0,
  },
  cardMetaRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  cardHeaderActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  p0Dot: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.destructive,
    animationName: { default: p0Pulse, [REDUCED_MOTION]: 'none' },
    animationDuration: '1.8s',
    animationIterationCount: 'infinite',
    animationTimingFunction: 'ease-out',
    flexShrink: 0,
  },
  cardBodyWrap: {
    position: 'relative',
    flex: '1 1 0%',
    minHeight: 0,
    width: '100%',
    display: 'flex',
    flexDirection: 'column',
  },
  cardBodyScroll: {
    flex: '1 1 0%',
    minHeight: 0,
    width: '100%',
  },
  cardBodyBottomFade: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: '28px',
    pointerEvents: 'none',
    backgroundImage: `linear-gradient(to bottom, transparent, ${colors.raisedBackground})`,
  },
  cardBody: {
    paddingInline: space[6],
    paddingTop: space[4],
    paddingBottom: space[6],
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    userSelect: 'text',
  },
  cardTitleBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  cardTitle: {
    margin: 0,
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    fontWeight: 600,
    letterSpacing: text.headingTracking,
    color: colors.label,
  },
  subMetaText: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  summaryBox: {
    position: 'relative',
    paddingLeft: space[4],
    paddingRight: space[3],
    paddingBlock: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, transparent, ${colors.accent} 16%)`,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 5%, ${colors.trayBackground})`,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.label,
    overflow: 'hidden',
  },
  summaryBar: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: '3px',
    backgroundColor: colors.accent,
  },
  sectionBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingTop: space[1],
  },
  sectionHeadingRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    color: colors.secondaryLabel,
  },
  sectionHeading: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    letterSpacing: '0.05em',
    textTransform: 'uppercase',
    color: colors.secondaryLabel,
  },
  suggestionBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    paddingInline: space[3],
    paddingBlock: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, transparent, ${colors.accent} 26%)`,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 9%, ${colors.raisedBackground})`,
    backgroundImage: sheen.raised,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
  },
  suggestionApplyButton: {
    flexShrink: 0,
  },
  suggestionBannerLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  suggestionIconPill: {
    width: '22px',
    height: '22px',
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 18%)`,
    color: colors.accent,
    flexShrink: 0,
  },
  suggestionActionStrong: {
    fontWeight: 600,
    color: colors.label,
  },
  suggestionReason: {
    color: colors.secondaryLabel,
  },
  rawExcerptTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
    },
    fontSize: text.footnoteSize,
    cursor: 'pointer',
  },
  rawExcerptPre: {
    marginTop: space[2],
    marginBottom: 0,
    padding: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.wellBackground,
    fontSize: text.captionSize,
    lineHeight: 1.55,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    color: colors.secondaryLabel,
  },
  controlDock: {
    width: '100%',
    maxWidth: '620px',
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  primaryButtonsRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
  },
  leftActionButton: {
    minWidth: '148px',
    boxShadow: shadow.medium,
    borderColor: {
      default: `color-mix(in oklab, ${colors.label} 12%, ${colors.separator})`,
      ':hover': `color-mix(in oklab, transparent, ${colors.destructive} 48%)`,
    },
    color: {
      default: colors.label,
      ':hover': colors.destructive,
    },
  },
  splitGroup: {
    display: 'inline-flex',
    alignItems: 'stretch',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    overflow: 'hidden',
    boxShadow: `0 6px 24px -6px color-mix(in oklab, transparent, ${colors.accent} 48%), ${shadow.medium}`,
  },
  splitMain: {
    minWidth: '132px',
    borderTopRightRadius: 0,
    borderBottomRightRadius: 0,
  },
  splitTrigger: {
    borderTopLeftRadius: 0,
    borderBottomLeftRadius: 0,
    paddingInline: space[2],
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: `color-mix(in oklab, ${colors.background} 24%, transparent)`,
  },
  presetMenuItem: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    width: '100%',
  },
  replyForm: {
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    boxShadow: shadow.medium,
  },
  replyInput: {
    width: '100%',
  },
  replyTrailing: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  deckFooterRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingInline: space[1],
  },
  progressPips: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
  },
  progressPip: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 18%)`,
    transitionProperty: 'width, background-color',
    transitionDuration: duration.regular,
    transitionTimingFunction: ease.standard,
  },
  progressPipActive: {
    width: '20px',
    backgroundColor: colors.accent,
    boxShadow: `0 0 10px color-mix(in oklab, transparent, ${colors.accent} 55%)`,
  },
  deckCounter: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  listContainer: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '880px',
    marginInline: 'auto',
    paddingInline: space[6],
    paddingBlock: space[6],
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  listCard: {
    position: 'relative',
    paddingLeft: space[6],
    paddingRight: space[4],
    paddingBlock: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: {
      default: colors.separator,
      ':hover': `color-mix(in oklab, ${colors.label} 16%, ${colors.separator})`,
    },
    backgroundColor: colors.raisedBackground,
    backgroundImage: sheen.raised,
    boxShadow: {
      default: shadow.card,
      ':hover': shadow.medium,
    },
    transform: {
      default: 'translateY(0)',
      ':hover': 'translateY(-1px)',
    },
    overflow: 'hidden',
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    animationName: { default: listEnter, [REDUCED_MOTION]: 'none' },
    animationDuration: '220ms',
    animationTimingFunction: ease.standard,
    transitionProperty: 'border-color, box-shadow, transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  listStatusBar: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: '3px',
  },
  listStatusDispatched: {
    backgroundColor: colors.accent,
  },
  listStatusSkipped: {
    backgroundColor: colors.warning,
  },
  listStatusPending: {
    backgroundColor: colors.success,
  },
  listStatusArchived: {
    backgroundColor: colors.gray3,
  },
  listCardHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  listCardTitle: {
    margin: 0,
    fontSize: text.calloutSize,
    lineHeight: text.calloutLeading,
    fontWeight: 600,
    color: colors.label,
  },
  listCardSummary: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  emptyState: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[4],
    minHeight: 'calc(100vh - 56px)',
    paddingBlock: space[8],
    paddingInline: space[6],
    textAlign: 'center',
    maxWidth: '480px',
    marginInline: 'auto',
  },
  emptyMedallion: {
    width: '68px',
    height: '68px',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.accent,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 12%, ${colors.raisedBackground})`,
    backgroundImage: sheen.raised,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, transparent, ${colors.accent} 30%)`,
    boxShadow: `0 0 36px -6px color-mix(in oklab, transparent, ${colors.accent} 42%), ${shadow.popover}`,
  },
  emptyIcon: {
    width: '30px',
    height: '30px',
  },
  emptyTitle: {
    margin: 0,
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    fontWeight: 600,
    letterSpacing: text.headingTracking,
    color: colors.label,
  },
  emptyStatsRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
  },
  emptyActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
  },
  icon14: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
  },
  icon16: {
    width: '16px',
    height: '16px',
    flexShrink: 0,
  },
  icon18: {
    width: '18px',
    height: '18px',
    flexShrink: 0,
  },
});

function sourceLabel(kind: TriageSourceKind, copy: FeedbackTriageCopy): string {
  switch (kind) {
    case 'github_issue':
      return copy.source.issue;
    case 'github_pr':
      return copy.source.pr;
    case 'lody_feedback':
      return copy.source.mcp;
    case 'custom':
      return copy.source.custom;
  }
}

function SourceIcon({ kind }: { kind: TriageSourceKind }) {
  if (kind === 'github_issue') return <CircleDot {...stylex.props(styles.icon14)} />;
  if (kind === 'github_pr') return <GitPullRequest {...stylex.props(styles.icon14)} />;
  if (kind === 'lody_feedback') return <MessageSquareText {...stylex.props(styles.icon14)} />;
  return <Sparkles {...stylex.props(styles.icon14)} />;
}

function priorityTone(priority: TriageCard['priority']) {
  if (priority === 'p0') return 'danger' as const;
  if (priority === 'p1') return 'warning' as const;
  if (priority === 'p2') return 'running' as const;
  return 'neutral' as const;
}

function topAccentBarStyle(card: TriageCard) {
  if (card.priority === 'p0') return styles.accentBarP0;
  if (card.priority === 'p1') return styles.accentBarP1;
  if (card.sourceKind === 'github_pr') return styles.accentBarPr;
  if (card.sourceKind === 'lody_feedback') return styles.accentBarMcp;
  return styles.accentBarIssue;
}

function formatCompactDate(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  const numeric = /^\d+$/.test(raw.trim())
    ? raw.trim().length <= 10
      ? Number(raw.trim()) * 1000
      : Number(raw.trim())
    : Date.parse(raw.trim());
  if (!Number.isFinite(numeric)) return null;
  const date = new Date(numeric);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function isInteractiveElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest('button, a, input, textarea, select, [role="button"], [role="menuitem"]')
  );
}

function resolveSessionTarget(
  machine: MachineRef,
  settings: TriageSettings
): MachineRef | ProjectRef {
  if (settings.targetProjectId) {
    return {
      workspaceId: machine.workspaceId,
      machineId: machine.machineId,
      projectId: settings.targetProjectId,
    } as ProjectRef;
  }
  return machine;
}

function AssignMenu({
  card,
  members,
  copy,
  onAssign,
}: {
  card: TriageCard;
  members: readonly WorkspaceMemberSummary[];
  copy: FeedbackTriageCopy;
  onAssign: (member: WorkspaceMemberSummary | null) => void;
}) {
  return (
    <Menu.Root>
      <Menu.Trigger
        render={
          <Button size="mini" variant="ghost" aria-label={copy.actions.assign}>
            <UserPlus {...stylex.props(styles.icon14)} />
            {card.assigneeName ? card.assigneeName : copy.actions.assign}
          </Button>
        }
      />
      <Menu.Content align="end">
        {card.assigneeUserId ? (
          <Menu.Item onClick={() => onAssign(null)}>
            <X {...stylex.props(styles.icon14)} />
            {copy.actions.unassign}
          </Menu.Item>
        ) : null}
        {members.length === 0 ? (
          <Menu.Item disabled>{copy.actions.noMembers}</Menu.Item>
        ) : (
          members.map((member) => (
            <Menu.Item key={member.userId} onClick={() => onAssign(member)}>
              {member.displayName}
            </Menu.Item>
          ))
        )}
      </Menu.Content>
    </Menu.Root>
  );
}

function ActiveDeckBody({
  machine,
  workspaceId,
  members,
  copy,
}: {
  machine: MachineRef;
  workspaceId: string;
  members: readonly WorkspaceMemberSummary[];
  copy: FeedbackTriageCopy;
}) {
  const lody = useLody();

  const [tab, setTab] = useState<DeckTab>('pending');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [assigneeFilter, setAssigneeFilter] = useState<string>('all');
  const [sortByOverride, setSortByOverride] = useState<TriageSortBy | null>(null);
  const [selectedRightId, setSelectedRightId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [optimisticHidden, setOptimisticHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [intakeSession, setIntakeSession] = useState<SessionRef | null>(null);
  const [intakePending, setIntakePending] = useState(false);

  const [dragOffset, setDragOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [flyDirection, setFlyDirection] = useState<'left' | 'right' | null>(null);
  const dragStartRef = useRef<{ x: number; y: number; locked: 'h' | 'v' | null } | null>(null);
  const replyInputRef = useRef<HTMLInputElement | null>(null);
  const spotlightRef = useRef<HTMLDivElement | null>(null);
  const flyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const deckQuery = useQuery(machine, getDeckDescriptor, {
    status: tab,
    sourceKind: sourceFilter,
    ...(assigneeFilter !== 'all' ? { assigneeUserId: assigneeFilter } : {}),
    ...(sortByOverride ? { sortBy: sortByOverride } : {}),
  });
  const applyAction = useMutation(machine, applyCardActionDescriptor);
  const deleteCard = useMutation(machine, deleteCardDescriptor);

  useEffect(() => {
    return () => {
      if (flyTimerRef.current) clearTimeout(flyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (deckQuery.status !== 'ready' || optimisticHidden.size === 0) return;
    const present = new Set(deckQuery.data.cards.map((card) => card.sourceKey));
    const stillPresent = [...optimisticHidden].filter((key) => present.has(key));
    if (stillPresent.length !== optimisticHidden.size) {
      setOptimisticHidden(new Set(stillPresent));
    }
  }, [deckQuery, optimisticHidden]);

  const deckData = deckQuery.status === 'ready' ? deckQuery.data : null;
  const settings = deckData?.settings ?? null;

  const visibleCards = useMemo(() => {
    if (!deckData) return [];
    if (tab !== 'pending') return deckData.cards;
    return deckData.cards.filter((card) => !optimisticHidden.has(card.sourceKey));
  }, [deckData, optimisticHidden, tab]);

  const activeRightAction: TriageActionPreset | null = useMemo(() => {
    if (!settings) return null;
    const chosen = selectedRightId
      ? settings.rightActions.find((item) => item.id === selectedRightId)
      : undefined;
    return (
      chosen ??
      settings.rightActions.find((item) => item.id === settings.defaultRightActionId) ??
      settings.rightActions[0] ??
      null
    );
  }, [selectedRightId, settings]);

  const hideOptimistically = useCallback((sourceKey: string) => {
    setOptimisticHidden((prev) => {
      const next = new Set(prev);
      next.add(sourceKey);
      return next;
    });
  }, []);

  const revealOptimistically = useCallback((sourceKey: string) => {
    setOptimisticHidden((prev) => {
      if (!prev.has(sourceKey)) return prev;
      const next = new Set(prev);
      next.delete(sourceKey);
      return next;
    });
  }, []);

  const dispatchCardToAgent = useCallback(
    async (
      card: TriageCard,
      params: {
        direction: 'left' | 'right' | 'reply';
        actionLabel: string;
        promptTemplate: string;
        roleId?: string;
        reply?: string;
      }
    ) => {
      if (!settings) return;
      setErrorBanner(null);
      const renderedPrompt = renderTriagePrompt(params.promptTemplate, card, {
        reply: params.reply,
      });
      const resolvedRoleId = params.roleId ?? settings.defaultRoleId;
      const target = resolveSessionTarget(machine, settings);
      const previousReply = params.reply ?? '';

      hideOptimistically(card.sourceKey);
      if (params.direction === 'reply') setReplyText('');

      try {
        const createdSession = await lody.sessions.create(target, {
          requestId: `feedback-triage:${card.sourceKey}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
          ...(resolvedRoleId ? { roleId: resolvedRoleId } : {}),
          prompt: renderedPrompt,
          ...(card.sourceKind === 'github_pr' && card.url ? { pullRequestUrl: card.url } : {}),
        });
        await applyAction.mutate({
          kind: 'dispatch',
          sourceKey: card.sourceKey,
          direction: params.direction,
          actionLabel: params.actionLabel,
          prompt: renderedPrompt,
          ...(params.reply ? { note: params.reply } : {}),
          sessionId: createdSession.sessionId,
        });
        lody.ui.toast(copy.status.dispatchedToast(params.actionLabel));
      } catch (err) {
        revealOptimistically(card.sourceKey);
        if (params.direction === 'reply' && previousReply) {
          setReplyText(previousReply);
        }
        setErrorBanner(
          copy.status.dispatchFailed(
            params.actionLabel,
            err instanceof Error ? err.message : String(err)
          )
        );
      }
    },
    [applyAction, copy.status, hideOptimistically, lody, machine, revealOptimistically, settings]
  );

  const triggerSwipeAction = useCallback(
    (card: TriageCard, direction: 'left' | 'right', overrideRight?: TriageActionPreset) => {
      if (!settings) return;
      const preset = direction === 'left' ? settings.leftAction : (overrideRight ?? activeRightAction);
      if (!preset) return;
      setFlyDirection(direction);
      setDragOffset(0);
      setDragging(false);
      if (flyTimerRef.current) clearTimeout(flyTimerRef.current);
      flyTimerRef.current = setTimeout(() => {
        setFlyDirection(null);
        void dispatchCardToAgent(card, {
          direction,
          actionLabel: preset.label,
          promptTemplate: preset.promptTemplate,
          roleId: preset.roleId,
        });
      }, FLY_OUT_MS);
    },
    [activeRightAction, dispatchCardToAgent, settings]
  );

  const handleSkip = useCallback(
    async (card: TriageCard) => {
      setErrorBanner(null);
      hideOptimistically(card.sourceKey);
      try {
        await applyAction.mutate({ kind: 'skip', sourceKey: card.sourceKey });
      } catch (err) {
        revealOptimistically(card.sourceKey);
        setErrorBanner(err instanceof Error ? err.message : String(err));
      }
    },
    [applyAction, hideOptimistically, revealOptimistically]
  );

  const handleAssign = useCallback(
    async (card: TriageCard, member: WorkspaceMemberSummary | null) => {
      setErrorBanner(null);
      try {
        await applyAction.mutate({
          kind: 'assign',
          sourceKey: card.sourceKey,
          assigneeUserId: member?.userId ?? null,
          assigneeName: member?.displayName ?? null,
        });
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : String(err));
      }
    },
    [applyAction]
  );

  const handleRestore = useCallback(
    async (card: TriageCard) => {
      setErrorBanner(null);
      try {
        await applyAction.mutate({ kind: 'restore', sourceKey: card.sourceKey });
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : String(err));
      }
    },
    [applyAction]
  );

  const handleDelete = useCallback(
    async (card: TriageCard) => {
      setErrorBanner(null);
      try {
        await deleteCard.mutate({ sourceKey: card.sourceKey });
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : String(err));
      }
    },
    [deleteCard]
  );

  const handleStartIntake = useCallback(async () => {
    if (!settings || intakePending) return;
    setErrorBanner(null);
    setIntakePending(true);
    try {
      const target = resolveSessionTarget(machine, settings);
      const roleId = settings.intakeRoleId ?? settings.defaultRoleId;
      const session = await lody.sessions.create(target, {
        requestId: `feedback-triage:intake:${Date.now()}`,
        ...(roleId ? { roleId } : {}),
        prompt: renderIntakePrompt(settings),
        skillIds: ['plugin:feedback-triage:feedback-triage'],
      });
      setIntakeSession(session);
      lody.ui.toast(copy.status.intakeStarted);
    } catch (err) {
      setErrorBanner(
        copy.status.intakeFailed(err instanceof Error ? err.message : String(err))
      );
    } finally {
      setIntakePending(false);
    }
  }, [copy.status, intakePending, lody, machine, settings]);

  const frontCard = tab === 'pending' ? (visibleCards[0] ?? null) : null;
  const secondCard = tab === 'pending' ? (visibleCards[1] ?? null) : null;
  const thirdCard = tab === 'pending' ? (visibleCards[2] ?? null) : null;

  useEffect(() => {
    if (tab !== 'pending' || !frontCard || !settings) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        triggerSwipeAction(frontCard, 'left');
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        triggerSwipeAction(frontCard, 'right');
      } else if (event.key.toLowerCase() === 's') {
        event.preventDefault();
        void handleSkip(frontCard);
      } else if (event.key === '/') {
        event.preventDefault();
        replyInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [frontCard, handleSkip, settings, tab, triggerSwipeAction]);

  const updateSpotlight = (event: PointerEvent<HTMLDivElement>) => {
    const el = spotlightRef.current;
    if (!el) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    el.style.setProperty('--triage-spot-x', `${x.toFixed(0)}px`);
    el.style.setProperty('--triage-spot-y', `${y.toFixed(0)}px`);
    el.style.opacity = '1';
  };

  const clearSpotlight = () => {
    const el = spotlightRef.current;
    if (el) el.style.opacity = '0';
  };

  const onCardPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || isInteractiveElement(event.target)) return;
    dragStartRef.current = { x: event.clientX, y: event.clientY, locked: null };
  };

  const onCardPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) {
      updateSpotlight(event);
      return;
    }
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (start.locked === null) {
      if (Math.abs(dx) < SWIPE_LOCK_PX && Math.abs(dy) < SWIPE_LOCK_PX) return;
      start.locked = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v';
      if (start.locked === 'h') {
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
        clearSpotlight();
      }
    }
    if (start.locked === 'h') {
      setDragOffset(dx);
    }
  };

  const onCardPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    dragStartRef.current = null;
    if (!start || start.locked !== 'h') {
      setDragging(false);
      setDragOffset(0);
      return;
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (frontCard && dragOffset <= -SWIPE_THRESHOLD_PX) {
      triggerSwipeAction(frontCard, 'left');
    } else if (frontCard && dragOffset >= SWIPE_THRESHOLD_PX) {
      triggerSwipeAction(frontCard, 'right');
    } else {
      setDragging(false);
      setDragOffset(0);
    }
  };

  const handleReplySubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = replyText.trim();
    if (!trimmed || !frontCard || !settings) return;
    void dispatchCardToAgent(frontCard, {
      direction: 'reply',
      actionLabel: copy.actions.customReplyAction,
      promptTemplate: settings.customReplyTemplate,
      reply: trimmed,
    });
  };

  const openSession = (sessionId: string) => {
    lody.sessions.open({
      workspaceId,
      machineId: machine.machineId,
      sessionId,
    } as SessionRef);
  };

  if (deckQuery.status === 'loading') {
    return (
      <div {...stylex.props(styles.emptyState)}>
        <Spinner />
      </div>
    );
  }

  if (deckQuery.status === 'unavailable') {
    return (
      <div {...stylex.props(styles.emptyState)}>
        <Alert.Root tone="warning">
          <Alert.Description>{copy.status.machineDisabled}</Alert.Description>
        </Alert.Root>
        <Button size="small" variant="secondary" onClick={() => lody.settings.open()}>
          {copy.actions.openSettings}
        </Button>
      </div>
    );
  }

  if (deckQuery.status === 'error') {
    return (
      <div {...stylex.props(styles.emptyState)}>
        <Alert.Root tone="danger">
          <Alert.Description>{deckQuery.message}</Alert.Description>
        </Alert.Root>
        <Button size="small" variant="secondary" onClick={deckQuery.refresh}>
          {copy.actions.retry}
        </Button>
      </div>
    );
  }

  const { counts } = deckQuery.data;
  const activeSettings = deckQuery.data.settings;
  const rightPreset = activeRightAction ?? activeSettings.rightActions[0]!;
  const sortOptions = getTriageSortOptions(copy);
  const activeSort: TriageSortBy =
    sortByOverride ??
    (tab === 'pending' ? (activeSettings.defaultSortBy ?? 'priority') : 'updated');

  const leftProgress =
    flyDirection === 'left' ? 1 : Math.min(1, Math.max(0, -dragOffset / SWIPE_THRESHOLD_PX));
  const rightProgress =
    flyDirection === 'right' ? 1 : Math.min(1, Math.max(0, dragOffset / SWIPE_THRESHOLD_PX));
  const swipeProgress = Math.max(leftProgress, rightProgress);

  const arcY = Math.min(28, Math.abs(dragOffset) * 0.08);
  const dragTransform =
    flyDirection === 'left'
      ? 'translate3d(-118%, 36px, 0) rotate(-16deg)'
      : flyDirection === 'right'
        ? 'translate3d(118%, 36px, 0) rotate(16deg)'
        : `translate3d(${dragOffset}px, ${arcY.toFixed(1)}px, 0) rotate(${(dragOffset * 0.036).toFixed(2)}deg)`;

  const frontBorderStyle =
    leftProgress > 0.08
      ? {
          borderColor: `color-mix(in oklab, ${colors.destructive} ${(leftProgress * 65).toFixed(0)}%, ${colors.separator})`,
          boxShadow: `0 0 ${(32 * leftProgress).toFixed(0)}px -4px color-mix(in oklab, transparent, ${colors.destructive} ${(leftProgress * 44).toFixed(0)}%), ${shadow.large}`,
        }
      : rightProgress > 0.08
        ? {
            borderColor: `color-mix(in oklab, ${colors.accent} ${(rightProgress * 70).toFixed(0)}%, ${colors.separator})`,
            boxShadow: `0 0 ${(32 * rightProgress).toFixed(0)}px -4px color-mix(in oklab, transparent, ${colors.accent} ${(rightProgress * 46).toFixed(0)}%), ${shadow.large}`,
          }
        : undefined;

  const back1Style = {
    transform: `translate3d(${(15 * (1 - swipeProgress)).toFixed(1)}px, ${(-19 * (1 - swipeProgress)).toFixed(1)}px, 0) rotate(${(1.0 * (1 - swipeProgress)).toFixed(2)}deg) scale(${(0.974 + 0.026 * swipeProgress).toFixed(3)})`,
    opacity: Number((0.88 + 0.12 * swipeProgress).toFixed(3)),
  };

  const back2Style = {
    transform: `translate3d(${(30 - 15 * swipeProgress).toFixed(1)}px, ${(-38 + 19 * swipeProgress).toFixed(1)}px, 0) rotate(${(2.0 - 1.0 * swipeProgress).toFixed(2)}deg) scale(${(0.948 + 0.026 * swipeProgress).toFixed(3)})`,
    opacity: Number((0.62 + 0.26 * swipeProgress).toFixed(3)),
  };

  const leftOrbOpacity =
    tab === 'pending'
      ? Number(
          Math.min(
            0.55,
            (frontCard?.priority === 'p0' ? 0.2 : 0.06) + leftProgress * 0.42
          ).toFixed(2)
        )
      : 0.04;
  const rightOrbOpacity =
    tab === 'pending'
      ? Number(Math.min(0.6, 0.16 + rightProgress * 0.44).toFixed(2))
      : 0.1;

  const assigneeFilterItems = [
    { value: 'all', label: copy.filter.allAssignees },
    { value: '__unassigned__', label: copy.filter.unassigned },
    ...members.map((member) => ({
      value: member.userId,
      label: member.displayName,
    })),
  ];

  const frontDateLabel = frontCard ? formatCompactDate(frontCard.sourceCreatedAt) : null;
  const pipCount = Math.min(visibleCards.length, 8);

  return (
    <div {...stylex.props(styles.page)}>
      <header {...stylex.props(styles.topBar)}>
        <div {...stylex.props(styles.topBarGroup)}>
          <div {...stylex.props(styles.titleGroup)}>
            <span {...stylex.props(styles.brandMark)} aria-hidden="true">
              <Layers {...stylex.props(styles.icon16)} />
            </span>
            <h1 {...stylex.props(styles.pageTitle)}>{copy.title}</h1>
          </div>

          <Tabs.Root
            value={tab}
            onValueChange={(next) => {
              if (
                next === 'pending' ||
                next === 'dispatched' ||
                next === 'skipped' ||
                next === 'all'
              ) {
                setTab(next);
              }
            }}
          >
            <Tabs.List size="small">
              <Tabs.Tab value="pending">
                {copy.tabs.deck} ({counts.pending})
              </Tabs.Tab>
              <Tabs.Tab value="dispatched">
                {copy.tabs.dispatched} ({counts.dispatched})
              </Tabs.Tab>
              <Tabs.Tab value="skipped">
                {copy.tabs.skipped} ({counts.skipped})
              </Tabs.Tab>
              <Tabs.Tab value="all">{copy.tabs.all}</Tabs.Tab>
            </Tabs.List>
          </Tabs.Root>

          <div {...stylex.props(styles.sourceTray)} role="group" aria-label={copy.source.all}>
            {(
              [
                ['all', copy.source.all],
                ['github_issue', `${copy.source.issue} (${counts.github_issue})`],
                ['github_pr', `${copy.source.pr} (${counts.github_pr})`],
                ['lody_feedback', `${copy.source.mcp} (${counts.lody_feedback})`],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={sourceFilter === value}
                {...stylex.props(
                  styles.sourcePill,
                  sourceFilter === value && styles.sourcePillActive
                )}
                onClick={() => setSourceFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div {...stylex.props(styles.topBarRight)}>
          <Select.Root
            items={sortOptions}
            value={activeSort}
            onValueChange={(next) => {
              if (next) setSortByOverride(next);
            }}
          >
            <Select.Trigger
              size="small"
              aria-label={copy.sort.label}
              data-testid="triage-sort-select"
              xstyle={styles.compactSelectTrigger}
            >
              <ArrowUpDown {...stylex.props(styles.icon14)} />
              <Select.Value />
            </Select.Trigger>
            <Select.Content>
              {sortOptions.map((item) => (
                <Select.Item key={item.value} value={item.value}>
                  {item.label}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>

          {members.length > 0 ? (
            <Select.Root
              items={assigneeFilterItems}
              value={assigneeFilter}
              onValueChange={(next) => {
                if (next) setAssigneeFilter(next);
              }}
            >
              <Select.Trigger
                size="small"
                aria-label={copy.filter.assignee}
                xstyle={styles.compactSelectTrigger}
              >
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {assigneeFilterItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          ) : null}

          {intakeSession ? (
            <Button
              size="small"
              variant="ghost"
              onClick={() => lody.sessions.open(intakeSession)}
            >
              <ExternalLink {...stylex.props(styles.icon14)} />
              {copy.actions.openIntake}
            </Button>
          ) : null}

          <Button
            size="small"
            variant="secondary"
            disabled={intakePending}
            xstyle={styles.intakeCtaButton}
            onClick={() => void handleStartIntake()}
          >
            <Sparkles {...stylex.props(styles.icon14)} />
            {intakePending ? copy.actions.syncing : copy.actions.syncCards}
          </Button>

          <Button
            icon
            size="small"
            variant="ghost"
            aria-label={copy.actions.openSettings}
            onClick={() => lody.settings.open()}
          >
            <Settings {...stylex.props(styles.icon14)} />
          </Button>
        </div>
      </header>

      {errorBanner ? (
        <div {...stylex.props(styles.errorBanner)}>
          <Alert.Root tone="danger">
            <Alert.Description>{errorBanner}</Alert.Description>
          </Alert.Root>
        </div>
      ) : null}

      <div {...stylex.props(styles.stageViewport)}>
        <div {...stylex.props(styles.stageDotGrid)} aria-hidden="true" />
        <div {...stylex.props(styles.ambientLayer)} aria-hidden="true">
          <div
            {...stylex.props(styles.ambientOrbLeft)}
            style={{
              opacity: leftOrbOpacity,
              transform: `scale(${(1 + leftProgress * 0.2).toFixed(2)})`,
            }}
          />
          <div
            {...stylex.props(styles.ambientOrbRight)}
            style={{
              opacity: rightOrbOpacity,
            }}
          />
          <div {...stylex.props(styles.ambientOrbCenter)} />
        </div>

        <ScrollArea {...stylex.props(styles.stageScroll)}>
          {tab === 'pending' ? (
            frontCard ? (
              <div {...stylex.props(styles.deckStage)}>
                <div {...stylex.props(styles.deckArena)}>
                  <button
                    type="button"
                    aria-label={activeSettings.leftAction.label}
                    {...stylex.props(styles.sideCueButton)}
                    onClick={() => triggerSwipeAction(frontCard, 'left')}
                  >
                    <span
                      {...stylex.props(
                        styles.sideCueOrb,
                        styles.sideCueOrbLeftHover,
                        leftProgress >= 0.45 && styles.sideCueOrbActiveLeft
                      )}
                      style={
                        leftProgress > 0.05
                          ? {
                              transform: `scale(${(1 + leftProgress * 0.16).toFixed(3)}) translateX(${(-leftProgress * 6).toFixed(1)}px)`,
                            }
                          : undefined
                      }
                    >
                      <ArrowLeft {...stylex.props(styles.icon18)} />
                    </span>
                    <span {...stylex.props(styles.sideCueMeta)}>
                      <span {...stylex.props(styles.sideCueLabel)}>
                        {activeSettings.leftAction.label}
                      </span>
                      <Kbd>←</Kbd>
                    </span>
                  </button>

                  <div {...stylex.props(styles.cardStack)}>
                    {thirdCard ? (
                      <div
                        aria-hidden="true"
                        style={back2Style}
                        {...stylex.props(
                          styles.deckCardBack2,
                          !dragging && styles.backCardTransition
                        )}
                      >
                        <div
                          {...stylex.props(
                            styles.cardTopAccentBar,
                            topAccentBarStyle(thirdCard)
                          )}
                        />
                      </div>
                    ) : null}

                    {secondCard ? (
                      <div
                        aria-hidden="true"
                        style={back1Style}
                        {...stylex.props(
                          styles.deckCardBack1,
                          !dragging && styles.backCardTransition
                        )}
                      >
                        <div
                          {...stylex.props(
                            styles.cardTopAccentBar,
                            topAccentBarStyle(secondCard)
                          )}
                        />
                        <div {...stylex.props(styles.peekHeader)}>
                          <Badge tone="neutral">
                            <SourceIcon kind={secondCard.sourceKind} />
                            {sourceLabel(secondCard.sourceKind, copy)} {secondCard.sourceId}
                          </Badge>
                          {secondCard.priority ? (
                            <Badge tone={priorityTone(secondCard.priority)}>
                              {secondCard.priority.toUpperCase()}
                            </Badge>
                          ) : null}
                        </div>
                        <p {...stylex.props(styles.peekTitle)}>{secondCard.title}</p>
                      </div>
                    ) : null}

                    <article
                      key={frontCard.sourceKey}
                      data-testid="triage-active-card"
                      onPointerDown={onCardPointerDown}
                      onPointerMove={onCardPointerMove}
                      onPointerUp={onCardPointerUp}
                      onPointerCancel={onCardPointerUp}
                      onPointerLeave={clearSpotlight}
                      style={{
                        transform: dragTransform,
                        opacity: flyDirection ? 0 : 1,
                        ...frontBorderStyle,
                      }}
                      {...stylex.props(
                        styles.deckCardFront,
                        !dragging && !flyDirection && styles.deckCardEnter,
                        dragging ? styles.deckCardDragging : styles.deckCardIdle
                      )}
                    >
                      <div
                        ref={spotlightRef}
                        aria-hidden="true"
                        {...stylex.props(styles.spotlightLayer)}
                      />
                      <div
                        {...stylex.props(
                          styles.cardTopAccentBar,
                          topAccentBarStyle(frontCard)
                        )}
                      />

                      {leftProgress > 0.14 ? (
                        <div
                          style={{
                            opacity: leftProgress,
                            transform: `rotate(8deg) scale(${(0.86 + leftProgress * 0.16).toFixed(3)})`,
                          }}
                          {...stylex.props(styles.stampOverlay, styles.stampLeft)}
                        >
                          <X {...stylex.props(styles.icon16)} />
                          {activeSettings.leftAction.label}
                        </div>
                      ) : null}
                      {rightProgress > 0.14 ? (
                        <div
                          style={{
                            opacity: rightProgress,
                            transform: `rotate(-8deg) scale(${(0.86 + rightProgress * 0.16).toFixed(3)})`,
                          }}
                          {...stylex.props(styles.stampOverlay, styles.stampRight)}
                        >
                          <Sparkles {...stylex.props(styles.icon16)} />
                          {rightPreset.label}
                        </div>
                      ) : null}

                      <div {...stylex.props(styles.cardHeader)}>
                        <div {...stylex.props(styles.cardMetaRow)}>
                          <Badge tone="neutral">
                            <SourceIcon kind={frontCard.sourceKind} />
                            {sourceLabel(frontCard.sourceKind, copy)} {frontCard.sourceId}
                          </Badge>
                          {frontCard.priority ? (
                            <Badge tone={priorityTone(frontCard.priority)}>
                              {frontCard.priority === 'p0' ? (
                                <span {...stylex.props(styles.p0Dot)} aria-hidden="true" />
                              ) : null}
                              {frontCard.priority.toUpperCase()}
                            </Badge>
                          ) : null}
                          {frontCard.repo ? (
                            <span {...stylex.props(styles.subMetaText)}>{frontCard.repo}</span>
                          ) : null}
                          {frontCard.author ? (
                            <span {...stylex.props(styles.subMetaText)}>@{frontCard.author}</span>
                          ) : null}
                          {frontDateLabel ? (
                            <span {...stylex.props(styles.subMetaText)}>{frontDateLabel}</span>
                          ) : null}
                        </div>

                        <div {...stylex.props(styles.cardHeaderActions)}>
                          {frontCard.url ? (
                            <Button
                              icon
                              size="mini"
                              variant="ghost"
                              aria-label={copy.actions.openSource}
                              onClick={() => void lody.ui.openExternalUrl(frontCard.url!)}
                            >
                              <ExternalLink {...stylex.props(styles.icon14)} />
                            </Button>
                          ) : null}
                          <AssignMenu
                            card={frontCard}
                            members={members}
                            copy={copy}
                            onAssign={(member) => void handleAssign(frontCard, member)}
                          />
                          <Button
                            size="mini"
                            variant="ghost"
                            aria-label={copy.actions.skip}
                            onClick={() => void handleSkip(frontCard)}
                          >
                            <SkipForward {...stylex.props(styles.icon14)} />
                            {copy.actions.skip}
                          </Button>
                        </div>
                      </div>

                      <div {...stylex.props(styles.cardBodyWrap)}>
                        <ScrollArea {...stylex.props(styles.cardBodyScroll)}>
                          <div {...stylex.props(styles.cardBody)}>
                          <div {...stylex.props(styles.cardTitleBlock)}>
                            <h2 {...stylex.props(styles.cardTitle)}>{frontCard.title}</h2>

                            {frontCard.labels.length > 0 ? (
                              <div {...stylex.props(styles.cardMetaRow)}>
                                {frontCard.labels.map((label) => (
                                  <Badge key={label} tone="neutral">
                                    {label}
                                  </Badge>
                                ))}
                              </div>
                            ) : null}
                          </div>

                          <div {...stylex.props(styles.summaryBox)}>
                            <span {...stylex.props(styles.summaryBar)} aria-hidden="true" />
                            {frontCard.summary}
                          </div>

                          {frontCard.suggestedAction ? (
                            <div {...stylex.props(styles.suggestionBanner)}>
                              <span {...stylex.props(styles.suggestionBannerLeft)}>
                                <span {...stylex.props(styles.suggestionIconPill)} aria-hidden="true">
                                  <Sparkles {...stylex.props(styles.icon14)} />
                                </span>
                                <span>
                                  <span {...stylex.props(styles.suggestionActionStrong)}>
                                    {frontCard.suggestedAction === 'left'
                                      ? activeSettings.leftAction.label
                                      : frontCard.suggestedAction === 'right'
                                        ? rightPreset.label
                                        : copy.actions.skip}
                                  </span>
                                  {frontCard.suggestedReason ? (
                                    <span {...stylex.props(styles.suggestionReason)}>
                                      {` — ${frontCard.suggestedReason}`}
                                    </span>
                                  ) : null}
                                </span>
                              </span>
                              <Button
                                icon
                                size="mini"
                                variant="ghost"
                                xstyle={styles.suggestionApplyButton}
                                aria-label={
                                  frontCard.suggestedAction === 'left'
                                    ? activeSettings.leftAction.label
                                    : frontCard.suggestedAction === 'right'
                                      ? rightPreset.label
                                      : copy.actions.skip
                                }
                                onClick={() => {
                                  if (frontCard.suggestedAction === 'left') {
                                    triggerSwipeAction(frontCard, 'left');
                                  } else if (frontCard.suggestedAction === 'right') {
                                    triggerSwipeAction(frontCard, 'right');
                                  } else {
                                    void handleSkip(frontCard);
                                  }
                                }}
                              >
                                {frontCard.suggestedAction === 'left' ? (
                                  <ArrowLeft {...stylex.props(styles.icon14)} />
                                ) : frontCard.suggestedAction === 'right' ? (
                                  <ArrowRight {...stylex.props(styles.icon14)} />
                                ) : (
                                  <SkipForward {...stylex.props(styles.icon14)} />
                                )}
                              </Button>
                            </div>
                          ) : null}

                          {frontCard.background.trim() ? (
                            <section {...stylex.props(styles.sectionBlock)}>
                              <div {...stylex.props(styles.sectionHeadingRow)}>
                                <FileText {...stylex.props(styles.icon14)} />
                                <h3 {...stylex.props(styles.sectionHeading)}>
                                  {copy.sections.background}
                                </h3>
                              </div>
                              <SkillMarkdownFallback content={frontCard.background} />
                            </section>
                          ) : null}

                          {frontCard.nextSteps.trim() ? (
                            <section {...stylex.props(styles.sectionBlock)}>
                              <div {...stylex.props(styles.sectionHeadingRow)}>
                                <ListChecks {...stylex.props(styles.icon14)} />
                                <h3 {...stylex.props(styles.sectionHeading)}>
                                  {copy.sections.nextSteps}
                                </h3>
                              </div>
                              <SkillMarkdownFallback content={frontCard.nextSteps} />
                            </section>
                          ) : null}

                          {frontCard.rawExcerpt?.trim() ? (
                            <Collapsible.Root>
                              <Collapsible.Trigger
                                render={
                                  <button
                                    type="button"
                                    {...stylex.props(styles.rawExcerptTrigger)}
                                  >
                                    <ChevronDown {...stylex.props(styles.icon14)} />
                                    {copy.sections.originalExcerpt}
                                  </button>
                                }
                              />
                              <Collapsible.Panel>
                                <pre {...stylex.props(styles.rawExcerptPre)}>
                                  {frontCard.rawExcerpt}
                                </pre>
                              </Collapsible.Panel>
                            </Collapsible.Root>
                          ) : null}

                          {frontCard.createdBySessionId ? (
                            <div>
                              <Button
                                size="mini"
                                variant="ghost"
                                onClick={() => openSession(frontCard.createdBySessionId!)}
                              >
                                <ExternalLink {...stylex.props(styles.icon14)} />
                                {copy.actions.analyzerSession}
                              </Button>
                            </div>
                          ) : null}
                          </div>
                        </ScrollArea>
                        <div {...stylex.props(styles.cardBodyBottomFade)} aria-hidden="true" />
                      </div>
                    </article>
                  </div>

                  <button
                    type="button"
                    aria-label={rightPreset.label}
                    {...stylex.props(styles.sideCueButton)}
                    onClick={() => triggerSwipeAction(frontCard, 'right')}
                  >
                    <span
                      {...stylex.props(
                        styles.sideCueOrb,
                        styles.sideCueOrbRightHover,
                        rightProgress >= 0.45 && styles.sideCueOrbActiveRight
                      )}
                      style={
                        rightProgress > 0.05
                          ? {
                              transform: `scale(${(1 + rightProgress * 0.16).toFixed(3)}) translateX(${(rightProgress * 6).toFixed(1)}px)`,
                            }
                          : undefined
                      }
                    >
                      <ArrowRight {...stylex.props(styles.icon18)} />
                    </span>
                    <span {...stylex.props(styles.sideCueMeta)}>
                      <span {...stylex.props(styles.sideCueLabel)}>{rightPreset.label}</span>
                      <Kbd>→</Kbd>
                    </span>
                  </button>
                </div>

                <div {...stylex.props(styles.controlDock)}>
                  <div {...stylex.props(styles.primaryButtonsRow)}>
                    <Button
                      size="medium"
                      variant="secondary"
                      data-testid="triage-left-action"
                      xstyle={styles.leftActionButton}
                      onClick={() => triggerSwipeAction(frontCard, 'left')}
                    >
                      <X {...stylex.props(styles.icon14)} />
                      {activeSettings.leftAction.label}
                    </Button>

                    <div {...stylex.props(styles.splitGroup)}>
                      <Button
                        size="medium"
                        variant="primary"
                        data-testid="triage-right-action"
                        xstyle={styles.splitMain}
                        onClick={() => triggerSwipeAction(frontCard, 'right')}
                      >
                        <Sparkles {...stylex.props(styles.icon14)} />
                        {rightPreset.label}
                      </Button>
                      <Menu.Root>
                        <Menu.Trigger
                          render={
                            <Button
                              size="medium"
                              variant="primary"
                              aria-label={copy.actions.chooseRightAction}
                              data-testid="triage-right-action-menu"
                              xstyle={styles.splitTrigger}
                            >
                              <ChevronDown {...stylex.props(styles.icon14)} />
                            </Button>
                          }
                        />
                        <Menu.Content align="end">
                          {activeSettings.rightActions.map((preset) => (
                            <Menu.Item
                              key={preset.id}
                              onClick={() => {
                                setSelectedRightId(preset.id);
                                triggerSwipeAction(frontCard, 'right', preset);
                              }}
                            >
                              <span {...stylex.props(styles.presetMenuItem)}>
                                <span>{preset.label}</span>
                                {preset.id === rightPreset.id ? (
                                  <Check {...stylex.props(styles.icon14)} />
                                ) : null}
                              </span>
                            </Menu.Item>
                          ))}
                        </Menu.Content>
                      </Menu.Root>
                    </div>
                  </div>

                  <form onSubmit={handleReplySubmit} {...stylex.props(styles.replyForm)}>
                    <Input
                      ref={replyInputRef}
                      size="large"
                      value={replyText}
                      placeholder={copy.actions.customReplyPlaceholder}
                      aria-label={copy.actions.customReplyPlaceholder}
                      data-testid="triage-custom-reply-input"
                      xstyle={styles.replyInput}
                      onChange={(event) => setReplyText(event.currentTarget.value)}
                      trailing={
                        <span {...stylex.props(styles.replyTrailing)}>
                          {!replyText.trim() ? <Kbd>/</Kbd> : null}
                          <Button
                            type="submit"
                            size="small"
                            variant={replyText.trim() ? 'primary' : 'secondary'}
                            disabled={!replyText.trim()}
                            data-testid="triage-custom-reply-submit"
                          >
                            <Send {...stylex.props(styles.icon14)} />
                            {copy.actions.send}
                          </Button>
                        </span>
                      }
                    />
                  </form>

                  <div {...stylex.props(styles.deckFooterRow)}>
                    <div {...stylex.props(styles.progressPips)} aria-hidden="true">
                      {Array.from({ length: pipCount }, (_, index) => (
                        <span
                          key={index}
                          {...stylex.props(
                            styles.progressPip,
                            index === 0 && styles.progressPipActive
                          )}
                        />
                      ))}
                    </div>
                    <div {...stylex.props(styles.deckCounter)}>
                      {copy.status.remaining(visibleCards.length)}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div {...stylex.props(styles.emptyState)}>
                <div {...stylex.props(styles.emptyMedallion)} aria-hidden="true">
                  <CheckCircle2 {...stylex.props(styles.emptyIcon)} />
                </div>
                <h2 {...stylex.props(styles.emptyTitle)}>{copy.status.emptyDeck}</h2>
                {counts.dispatched > 0 || counts.skipped > 0 ? (
                  <div {...stylex.props(styles.emptyStatsRow)}>
                    {counts.dispatched > 0 ? (
                      <Badge tone="running">
                        {copy.tabs.dispatched} · {counts.dispatched}
                      </Badge>
                    ) : null}
                    {counts.skipped > 0 ? (
                      <Badge tone="warning">
                        {copy.tabs.skipped} · {counts.skipped}
                      </Badge>
                    ) : null}
                  </div>
                ) : null}
                <div {...stylex.props(styles.emptyActions)}>
                  <Button
                    size="small"
                    variant="primary"
                    disabled={intakePending}
                    onClick={() => void handleStartIntake()}
                  >
                    <Sparkles {...stylex.props(styles.icon14)} />
                    {copy.actions.syncCards}
                  </Button>
                  {counts.skipped > 0 ? (
                    <Button size="small" variant="secondary" onClick={() => setTab('skipped')}>
                      {copy.actions.reviewSkipped(counts.skipped)}
                    </Button>
                  ) : null}
                </div>
              </div>
            )
          ) : visibleCards.length === 0 ? (
            <div {...stylex.props(styles.emptyState)}>
              <div {...stylex.props(styles.emptyMedallion)} aria-hidden="true">
                <Inbox {...stylex.props(styles.emptyIcon)} />
              </div>
              <h2 {...stylex.props(styles.emptyTitle)}>{copy.status.emptyList}</h2>
            </div>
          ) : (
            <div {...stylex.props(styles.listContainer)}>
              {visibleCards.map((card) => (
                <div key={card.sourceKey} {...stylex.props(styles.listCard)}>
                  <span
                    aria-hidden="true"
                    {...stylex.props(
                      styles.listStatusBar,
                      card.status === 'dispatched'
                        ? styles.listStatusDispatched
                        : card.status === 'skipped'
                          ? styles.listStatusSkipped
                          : card.status === 'pending'
                            ? styles.listStatusPending
                            : styles.listStatusArchived
                    )}
                  />
                  <div {...stylex.props(styles.listCardHeader)}>
                    <div {...stylex.props(styles.cardMetaRow)}>
                      <Badge tone="neutral">
                        <SourceIcon kind={card.sourceKind} />
                        {sourceLabel(card.sourceKind, copy)} {card.sourceId}
                      </Badge>
                      {card.priority ? (
                        <Badge tone={priorityTone(card.priority)}>
                          {card.priority.toUpperCase()}
                        </Badge>
                      ) : null}
                      {card.dispatchedActionLabel ? (
                        <Badge tone="running">{card.dispatchedActionLabel}</Badge>
                      ) : (
                        <Badge tone="neutral">{card.status}</Badge>
                      )}
                      {card.assigneeName ? (
                        <Badge tone="neutral">{card.assigneeName}</Badge>
                      ) : null}
                    </div>
                    <div {...stylex.props(styles.cardHeaderActions)}>
                      {card.dispatchedSessionId ? (
                        <Button
                          size="mini"
                          variant="secondary"
                          onClick={() => openSession(card.dispatchedSessionId!)}
                        >
                          <ExternalLink {...stylex.props(styles.icon14)} />
                          {copy.actions.openSession}
                        </Button>
                      ) : null}
                      {card.url ? (
                        <Button
                          icon
                          size="mini"
                          variant="ghost"
                          aria-label={copy.actions.openSource}
                          onClick={() => void lody.ui.openExternalUrl(card.url!)}
                        >
                          <ExternalLink {...stylex.props(styles.icon14)} />
                        </Button>
                      ) : null}
                      <AssignMenu
                        card={card}
                        members={members}
                        copy={copy}
                        onAssign={(member) => void handleAssign(card, member)}
                      />
                      {card.status !== 'pending' ? (
                        <Button
                          size="mini"
                          variant="ghost"
                          onClick={() => void handleRestore(card)}
                        >
                          <RotateCcw {...stylex.props(styles.icon14)} />
                          {copy.actions.restore}
                        </Button>
                      ) : null}
                      <Button
                        icon
                        size="mini"
                        variant="ghost"
                        aria-label={copy.actions.delete}
                        onClick={() => void handleDelete(card)}
                      >
                        <Trash2 {...stylex.props(styles.icon14)} />
                      </Button>
                    </div>
                  </div>
                  <h3 {...stylex.props(styles.listCardTitle)}>{card.title}</h3>
                  <p {...stylex.props(styles.listCardSummary)}>{card.summary}</p>
                </div>
              ))}
            </div>
          )}
        </ScrollArea>
      </div>
    </div>
  );
}

export function FeedbackTriageScreen({ workspace }: ScreenProps) {
  const { i18n } = useTranslation();
  const copy = useMemo(
    () => getFeedbackTriageCopy(i18n.resolvedLanguage ?? i18n.language),
    [i18n.language, i18n.resolvedLanguage]
  );
  const lody = useLody();
  const machines = useLodyQuery(workspace, lodyQueries.machines);
  const installed = useLodyQuery(workspace, lodyQueries.plugins);
  const members = useLodyQuery(workspace, lodyQueries.members);

  const rows = machines.status === 'ready' ? machines.data.items : [];
  const { installed: installedMachines, enabled: enabledMachines } = useMemo(
    () =>
      installed.status === 'ready'
        ? triageMachineInstallations(installed.data.items)
        : { installed: new Set<string>(), enabled: new Map<string, MachineRef>() },
    [installed]
  );

  const targetRow = useMemo(
    () =>
      rows.find((row) => row.presence === 'online' && enabledMachines.has(row.machine.machineId)) ??
      rows.find(
        (row) => row.presence === 'online' && installedMachines.has(row.machine.machineId)
      ) ??
      rows.find((row) => row.presence === 'online') ??
      rows[0] ??
      null,
    [enabledMachines, installedMachines, rows]
  );

  if (machines.status === 'loading') {
    return (
      <div {...stylex.props(styles.emptyState)}>
        <Spinner />
      </div>
    );
  }

  if (!targetRow || targetRow.presence !== 'online') {
    return (
      <div {...stylex.props(styles.emptyState)}>
        <Alert.Root tone="warning">
          <Alert.Description>{copy.status.noOnlineMachine}</Alert.Description>
        </Alert.Root>
        <Button size="small" variant="secondary" onClick={() => lody.settings.open()}>
          {copy.actions.openSettings}
        </Button>
      </div>
    );
  }

  return (
    <ActiveDeckBody
      machine={targetRow.machine}
      workspaceId={workspace.workspaceId}
      members={members.status === 'ready' ? members.data.items : []}
      copy={copy}
    />
  );
}
