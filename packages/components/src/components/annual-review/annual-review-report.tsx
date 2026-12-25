import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Bot,
  Calendar,
  CalendarClock,
  Check,
  Copy,
  Cpu,
  Download,
  FileText,
  FolderGit2,
  GitMerge,
  Laptop,
  Minimize2,
  Monitor,
  Quote,
  Server,
  Share,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type { AgentConfigCliType } from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { AgentIcon } from '@/components/icons/agent-icon';
import { formatCompactNumber } from '@/lib/format-compact-number';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { toast } from '@/lib/toast';
import type {
  AnnualReviewDayCell,
  AnnualReviewModel,
  AnnualReviewSource,
} from '@/lib/annual-review';
import {
  ContributionHeatmap,
  HEATMAP_LEGEND_LEVELS,
  RadialRhythmDial,
  WeekdayRhythmBars,
  getHeatCellFill,
} from './annual-review-charts';
import { AnnualReviewShareDialog } from './annual-review-share-card';
import {
  ANNUAL_REVIEW_WATERCOLOR_MURAL_RIGHT,
  ARCHETYPE_CATALOG,
  EDITION_DEFAULT_NAMES,
  formatTraitTagLabel,
} from './archetype-catalog';
import {
  formatAgentHours,
  formatAnnualReviewMarkdown,
  formatDateSpan,
  formatHourRange,
  formatShortDate,
  resolveTopWeekdayIndex,
} from './report-markdown';

const CHRONOTYPE_LABELS: Record<AnnualReviewModel['rhythm']['chronotype'], string> = {
  dawn: 'Dawn builder',
  daylight: 'Daylight builder',
  twilight: 'Twilight builder',
  nocturnal: 'Nocturnal builder',
  'all-hours': 'All-hours builder',
};

const WEEKDAY_LABELS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

const CHRONOTYPE_STORY: Record<AnnualReviewModel['rhythm']['chronotype'], string> = {
  dawn: 'Your sharpest sessions arrive with first light, long before the day gets noisy.',
  daylight: 'You build in steady daylight rhythm, keeping momentum evenly across business hours.',
  twilight: 'Your focus crests as the evening settles in — quiet hours, long uninterrupted runs.',
  nocturnal:
    'You do your deepest engineering after midnight when the rest of the world slows down.',
  'all-hours': 'Your sessions span the full 24-hour clock, shipping whenever an idea catches fire.',
};

const DAY_PART_COLORS: Record<'morning' | 'afternoon' | 'evening' | 'night', string> = {
  morning: 'hsl(38 72% 58%)',
  afternoon: 'hsl(26 70% 56%)',
  evening: 'hsl(216 58% 54%)',
  night: 'hsl(228 38% 36%)',
};

function toAgentCliType(cliType: string): AgentConfigCliType {
  if (cliType === 'builtin' || cliType === 'registry' || cliType === 'custom') {
    return cliType;
  }
  return 'registry';
}

function splitRepoFullName(fullName: string): {
  readonly owner: string | null;
  readonly repo: string;
} {
  const slash = fullName.lastIndexOf('/');
  if (slash <= 0 || slash === fullName.length - 1) {
    return { owner: null, repo: fullName };
  }
  return {
    owner: fullName.slice(0, slash),
    repo: fullName.slice(slash + 1),
  };
}

function resolveLoudestMonth(
  monthly: AnnualReviewModel['calendar']['monthly'],
  locale: string
): string | null {
  let best = monthly[0];
  for (const item of monthly) {
    if (best && item.lines > best.lines) best = item;
  }
  if (!best || best.lines <= 0) return null;
  try {
    return new Intl.DateTimeFormat(locale, { month: 'long' }).format(new Date(2026, best.month, 1));
  } catch {
    return null;
  }
}

function computeDayPartShares(hourly: readonly number[]): ReadonlyArray<{
  readonly key: 'morning' | 'afternoon' | 'evening' | 'night';
  readonly range: string;
  readonly pct: number;
}> {
  const sum = (start: number, end: number) => {
    let acc = 0;
    for (let h = start; h < end; h += 1) acc += Math.max(0, hourly[h] ?? 0);
    return acc;
  };
  const buckets = [
    { key: 'morning' as const, range: '06–12', raw: sum(6, 12) },
    { key: 'afternoon' as const, range: '12–18', raw: sum(12, 18) },
    { key: 'evening' as const, range: '18–24', raw: sum(18, 24) },
    { key: 'night' as const, range: '00–06', raw: sum(0, 6) },
  ];
  const total = buckets.reduce((acc, b) => acc + b.raw, 0);
  return buckets.map((b) => ({
    key: b.key,
    range: b.range,
    pct: total > 0 ? Math.round((b.raw / total) * 100) : 0,
  }));
}

function MachineGlyph({ name }: { readonly name: string }) {
  const lower = name.toLowerCase();
  if (/macbook|laptop|air|notebook/.test(lower)) {
    return <Laptop size={14} strokeWidth={1.65} />;
  }
  if (/linux|vm|server|cloud|runner|docker|box|ec2/.test(lower)) {
    return <Server size={14} strokeWidth={1.65} />;
  }
  return <Monitor size={14} strokeWidth={1.65} />;
}

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100%',
    minWidth: 0,
    minHeight: 0,
    backgroundColor: colors.background,
    color: colors.label,
    fontFamily: 'var(--font-sans)',
  },
  header: {
    boxSizing: 'border-box',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    width: '100%',
    minHeight: '44px',
    paddingInline: space[4],
    backgroundColor: colors.background,
  },
  headerLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    fontSize: text.subheadlineSize,
    color: colors.secondaryLabel,
  },
  brandBadge: {
    width: '18px',
    height: '18px',
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    backgroundColor: colors.label,
    color: colors.background,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: '11px',
    fontWeight: 600,
    flexShrink: 0,
  },
  workspaceLabel: {
    display: {
      default: 'inline',
      '@media (max-width: 600px)': 'none',
    },
    color: colors.label,
    fontWeight: 600,
    letterSpacing: '-0.015em',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  headerSlash: {
    display: {
      default: 'inline',
      '@media (max-width: 600px)': 'none',
    },
    color: colors.tertiaryLabel,
  },
  headerTitle: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: {
      default: colors.secondaryLabel,
      '@media (max-width: 600px)': colors.label,
    },
    fontWeight: {
      default: 400,
      '@media (max-width: 600px)': 600,
    },
  },
  desktopOnlyGroup: {
    display: {
      default: 'inline-flex',
      '@media (max-width: 680px)': 'none',
    },
    alignItems: 'center',
    gap: space[2],
  },
  shareBtnText: {
    display: {
      default: 'inline',
      '@media (max-width: 520px)': 'none',
    },
  },
  enrichNote: {
    fontFamily: 'var(--font-mono)',
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
    marginInlineStart: space[2],
    whiteSpace: 'nowrap',
  },
  headerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
  },
  segmented: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    padding: '2px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
  },
  segBtn: {
    height: '24px',
    paddingInline: '9px',
    borderWidth: 0,
    borderRadius: '6px',
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    fontFamily: 'var(--font-mono)',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
  },
  segBtnActive: {
    backgroundColor: colors.trayRaised,
    color: colors.label,
    boxShadow: shadow.raised,
  },
  scrollArea: {
    flex: '1 1 0%',
    minHeight: 0,
    overflowY: 'auto',
    overflowX: 'hidden',
  },
  report: {
    width: '100%',
    maxWidth: '792px',
    marginInline: 'auto',
    paddingBlock: '36px 56px',
    paddingInline: 'clamp(16px, 4vw, 28px)',
    boxSizing: 'border-box',
  },
  sampleBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingBlock: '10px',
    paddingInline: '14px',
    marginBottom: space[6],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    fontSize: text.subheadlineSize,
    color: colors.secondaryLabel,
  },
  masthead: {
    position: 'relative',
    paddingBottom: space[6],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  mastheadHero: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'minmax(0, 1fr) 168px',
      '@media (max-width: 640px)': '1fr',
    },
    alignItems: 'center',
    gap: space[6],
  },
  mastheadArt: {
    position: 'relative',
    display: {
      default: 'flex',
      '@media (max-width: 640px)': 'none',
    },
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '6px',
  },
  mastheadWash: {
    position: 'absolute',
    inset: '-26px -34px -14px -22px',
    width: 'calc(100% + 56px)',
    height: 'calc(100% + 40px)',
    objectFit: 'cover',
    objectPosition: 'right center',
    borderRadius: '32px',
    opacity: 0.48,
    pointerEvents: 'none',
    userSelect: 'none',
    maskImage: 'radial-gradient(ellipse 72% 72% at 54% 48%, #000 34%, transparent 74%)',
    WebkitMaskImage: 'radial-gradient(ellipse 72% 72% at 54% 48%, #000 34%, transparent 74%)',
  },
  mastheadJelly: {
    position: 'relative',
    width: '148px',
    height: '148px',
    objectFit: 'contain',
    pointerEvents: 'none',
    userSelect: 'none',
    filter: 'drop-shadow(0 8px 18px rgba(34, 72, 128, 0.16))',
  },
  mastheadArchetypeCaption: {
    position: 'relative',
    fontSize: text.captionSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
    textAlign: 'center',
    whiteSpace: 'nowrap',
  },
  metaStrip: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '8px',
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    marginBottom: '10px',
  },
  metaDot: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.accent,
    display: 'inline-block',
    flexShrink: 0,
  },
  h1: {
    margin: 0,
    fontSize: 'clamp(28px, 4.2vw, 36px)',
    lineHeight: 1.12,
    fontWeight: 600,
    letterSpacing: '-0.03em',
    color: colors.label,
  },
  lead: {
    margin: '12px 0 0',
    fontSize: '15px',
    lineHeight: 1.62,
    color: colors.secondaryLabel,
    maxWidth: '580px',
  },
  leadStrong: {
    color: colors.label,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
  },
  traitRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '6px',
    marginTop: '14px',
  },
  traitPill: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '3px 10px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.secondaryBackground,
    fontSize: text.footnoteSize,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  kpiRow: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'repeat(4, minmax(0, 1fr))',
      '@media (max-width: 640px)': 'repeat(2, minmax(0, 1fr))',
    },
    gap: space[4],
    marginTop: '24px',
    paddingTop: '20px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  kpiLabel: {
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    marginBottom: '3px',
  },
  kpiVal: {
    fontSize: '27px',
    lineHeight: 1.15,
    fontWeight: 600,
    letterSpacing: '-0.03em',
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
  },
  kpiSub: {
    marginTop: '3px',
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  diffAdd: {
    fontVariantNumeric: 'tabular-nums',
    color: colors.success,
  },
  diffDel: {
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
  },
  chapter: {
    paddingBlock: '28px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  chapterLast: {
    paddingBottom: 0,
    borderBottomWidth: 0,
  },
  chapterHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[3],
    marginBottom: '14px',
  },
  chapterTitleWrap: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '10px',
  },
  chapterNum: {
    fontFamily: 'var(--font-mono)',
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
  },
  h2: {
    margin: 0,
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    fontWeight: 600,
    letterSpacing: '-0.02em',
    color: colors.label,
  },
  chapterNote: {
    fontSize: text.subheadlineSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  card: {
    backgroundColor: colors.elevatedBackground,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    boxShadow: shadow.card,
    padding: '18px',
  },
  heatmapFooter: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    marginTop: '12px',
    paddingTop: '12px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    fontSize: text.subheadlineSize,
  },
  peakCallout: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[2],
    color: colors.secondaryLabel,
    minWidth: 0,
    flex: '1 1 320px',
  },
  peakIcon: {
    flexShrink: 0,
    transform: 'translateY(2px)',
    color: colors.tertiaryLabel,
  },
  legend: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
    flexShrink: 0,
  },
  legendSwatch: {
    width: '10px',
    height: '10px',
    borderRadius: '2px',
    display: 'inline-block',
  },
  /* 02 · Agent watermark bento + compact side stack */
  fleetLayout: {
    display: 'grid',
    gridTemplateColumns: {
      default: '1.32fr 1fr',
      '@media (max-width: 680px)': '1fr',
    },
    gap: space[3],
    alignItems: 'stretch',
  },
  fleetLayoutSingle: {
    gridTemplateColumns: '1fr',
  },
  agentBentoGrid: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'repeat(2, minmax(0, 1fr))',
      '@media (max-width: 480px)': '1fr',
    },
    gap: '10px',
  },
  agentWatermarkCard: {
    position: 'relative',
    overflow: 'hidden',
    backgroundColor: colors.elevatedBackground,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    boxShadow: shadow.card,
    padding: '14px 15px',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between',
    gap: '10px',
    minHeight: '112px',
    minWidth: 0,
  },
  agentWatermarkCardLead: {
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.raised,
  },
  agentLeadWash: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    objectPosition: 'right center',
    opacity: 0.44,
    pointerEvents: 'none',
    userSelect: 'none',
    maskImage: 'radial-gradient(ellipse 92% 96% at 86% 24%, #000 22%, transparent 78%)',
    WebkitMaskImage: 'radial-gradient(ellipse 92% 96% at 86% 24%, #000 22%, transparent 78%)',
  },
  agentWatermarkBg: {
    position: 'absolute',
    right: '-14px',
    bottom: '-18px',
    width: '86px',
    height: '86px',
    opacity: 0.08,
    transform: 'rotate(-8deg)',
    pointerEvents: 'none',
    userSelect: 'none',
    color: colors.label,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  agentWatermarkBgLead: {
    opacity: 0.11,
  },
  agentWatermarkSvg: {
    width: '82px',
    height: '82px',
  },
  agentCardTop: {
    position: 'relative',
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[2],
  },
  agentCardPct: {
    fontSize: '24px',
    lineHeight: 1.05,
    fontWeight: 600,
    letterSpacing: '-0.03em',
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
  },
  agentCardMetaRight: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
  },
  agentCardSessions: {
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
    whiteSpace: 'nowrap',
  },
  agentCardInfo: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
  },
  agentCardName: {
    fontSize: text.bodySize,
    fontWeight: 600,
    letterSpacing: '-0.015em',
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  agentCardMeta: {
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  fleetSideStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    minWidth: 0,
  },
  compactRegion: {
    backgroundColor: colors.secondaryBackground,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    padding: '12px 14px',
    flex: '1 1 auto',
  },
  regionHeaderRow: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[2],
    marginBottom: '8px',
  },
  regionHeaderMeta: {
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
  },
  subtleTitle: {
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
    marginBottom: '10px',
  },
  subtleTitleInline: {
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  listRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: '5.5px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    fontSize: text.footnoteSize,
  },
  listRowFirst: {
    paddingTop: 0,
  },
  listRowLast: {
    paddingBottom: 0,
    borderBottomWidth: 0,
  },
  rowLeading: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '7px',
    minWidth: 0,
    color: colors.label,
  },
  rowIcon: {
    color: colors.secondaryLabel,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  rowLabelText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  muted: {
    color: colors.secondaryLabel,
    fontWeight: 400,
  },
  tabularVal: {
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    color: colors.label,
    fontWeight: 500,
  },
  /* 03 · When you found flow — 24h solar/lunar dial + editorial chronotype panel */
  rhythmShell: {
    backgroundColor: colors.elevatedBackground,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    boxShadow: shadow.card,
    padding: '20px 22px',
    display: 'grid',
    gridTemplateColumns: {
      default: '264px minmax(0, 1fr)',
      '@media (max-width: 680px)': '1fr',
    },
    gap: '24px',
    alignItems: 'center',
  },
  dialColumn: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '6px',
  },
  dialLegend: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '14px',
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
  },
  dialLegendItem: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
  },
  dialLegendDot: {
    width: '7px',
    height: '7px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    display: 'inline-block',
  },
  rhythmEditorial: {
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    minWidth: 0,
  },
  chronoTitleRow: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[2],
  },
  chronoTitle: {
    margin: 0,
    fontSize: '18px',
    lineHeight: 1.25,
    fontWeight: 600,
    letterSpacing: '-0.02em',
    color: colors.label,
  },
  chronoPeakPill: {
    fontSize: text.footnoteSize,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
  chronoCopy: {
    margin: '5px 0 0',
    fontSize: text.subheadlineSize,
    lineHeight: 1.55,
    color: colors.secondaryLabel,
  },
  dayArcWrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: '7px',
  },
  dayArcBar: {
    display: 'flex',
    height: '7px',
    borderRadius: radius.full,
    overflow: 'hidden',
    gap: '2px',
  },
  dayArcLabels: {
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: '8px',
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  dayArcLabelItem: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
  },
  dayArcValStrong: {
    color: colors.label,
    fontWeight: 600,
  },
  weeklyBlock: {
    paddingTop: '12px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  flowFactsRow: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: '12px',
    paddingTop: '12px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  flowFact: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
  },
  flowFactVal: {
    fontSize: '17px',
    lineHeight: 1.15,
    fontWeight: 600,
    letterSpacing: '-0.02em',
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
  },
  flowFactLabel: {
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
  },
  /* 04 · Repositories & craft — dense asymmetric editorial bento */
  territoryLayout: {
    display: 'grid',
    gridTemplateColumns: {
      default: '1.22fr 1fr',
      '@media (max-width: 680px)': '1fr',
    },
    gap: space[3],
    alignItems: 'stretch',
  },
  repoPanel: {
    backgroundColor: colors.elevatedBackground,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    boxShadow: shadow.card,
    padding: '16px 18px',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    minWidth: 0,
  },
  leadRepoBlock: {
    position: 'relative',
    overflow: 'hidden',
    padding: '12px 14px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  leadRepoWatermark: {
    position: 'absolute',
    right: '-8px',
    bottom: '-14px',
    opacity: 0.06,
    color: colors.label,
    pointerEvents: 'none',
  },
  leadRepoTop: {
    position: 'relative',
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[2],
  },
  leadRepoEyebrow: {
    fontSize: text.captionSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  leadRepoName: {
    position: 'relative',
    fontSize: '17px',
    lineHeight: 1.2,
    fontWeight: 600,
    letterSpacing: '-0.02em',
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  repoOwnerText: {
    fontWeight: 400,
    color: colors.tertiaryLabel,
  },
  repoShareBig: {
    fontSize: '18px',
    fontWeight: 600,
    letterSpacing: '-0.02em',
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
  },
  meterTrack: {
    width: '100%',
    height: '4px',
    borderRadius: radius.full,
    backgroundColor: colors.wellBackground,
    overflow: 'hidden',
  },
  meterFillPrimary: {
    display: 'block',
    height: '100%',
    borderRadius: radius.full,
    backgroundColor: colors.label,
    opacity: 0.78,
  },
  repoMetaRow: {
    position: 'relative',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '12px',
    fontSize: text.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  repoMetaItem: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
  },
  repoMetaStrong: {
    color: colors.label,
    fontWeight: 500,
  },
  secondaryRepoList: {
    display: 'flex',
    flexDirection: 'column',
  },
  secondaryRepoRow: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: '8px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  secondaryRepoRowFirst: { paddingTop: '2px' },
  secondaryRepoRowLast: { paddingBottom: 0, borderBottomWidth: 0 },
  secondaryRepoName: {
    fontSize: text.subheadlineSize,
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  secondaryRepoStats: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '10px',
    fontSize: text.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
  territorySideStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    minWidth: 0,
  },
  signatureCard: {
    backgroundColor: colors.elevatedBackground,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    boxShadow: shadow.card,
    padding: '14px 16px',
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  signatureEyebrow: {
    fontSize: text.captionSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  signatureTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: 1.4,
    fontWeight: 600,
    letterSpacing: '-0.015em',
    color: colors.label,
  },
  signatureMeta: {
    fontSize: text.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  telemetryGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: '8px',
    flex: '1 1 auto',
  },
  telemetryTile: {
    backgroundColor: colors.secondaryBackground,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    padding: '10px 11px',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between',
    gap: '6px',
    minWidth: 0,
  },
  telemetryIcon: {
    color: colors.tertiaryLabel,
    display: 'inline-flex',
    alignItems: 'center',
  },
  telemetryVal: {
    fontSize: '17px',
    lineHeight: 1.1,
    fontWeight: 600,
    letterSpacing: '-0.02em',
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
  },
  telemetryLabel: {
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
    lineHeight: 1.25,
  },
  closingBand: {
    marginTop: space[6],
    paddingBlock: '16px',
    paddingInline: '18px',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[4],
  },
  closingCopy: {
    flex: '1 1 240px',
    minWidth: 0,
    fontSize: text.subheadlineSize,
    color: colors.secondaryLabel,
  },
  closingTitle: {
    display: 'block',
    color: colors.label,
    fontWeight: 600,
    marginBottom: '2px',
  },
  closingActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
  },
  emptyText: {
    fontSize: text.subheadlineSize,
    color: colors.secondaryLabel,
    margin: 0,
  },
});

export type AnnualReviewReportProps = {
  readonly model: AnnualReviewModel;
  readonly hasWorkspaceData: boolean;
  readonly isEnriching?: boolean;
  readonly enrichmentDone?: number;
  readonly enrichmentTotal?: number;
  readonly mode: AnnualReviewSource;
  readonly onModeChange: (mode: AnnualReviewSource) => void;
  readonly onYearChange: (year: number) => void;
  readonly headerLeading?: ReactNode;
  readonly headerXStyle?: stylex.StyleXStyles;
  readonly interactiveClassName?: string;
};

export function AnnualReviewReport({
  model,
  hasWorkspaceData,
  isEnriching = false,
  enrichmentDone = 0,
  enrichmentTotal = 0,
  mode,
  onModeChange,
  onYearChange,
  headerLeading,
  headerXStyle,
  interactiveClassName,
}: AnnualReviewReportProps) {
  const { t, i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);

  const [hoveredDay, setHoveredDay] = useState<AnnualReviewDayCell | null>(null);
  const [selectedDay, setSelectedDay] = useState<AnnualReviewDayCell | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [mdCopied, setMdCopied] = useState(false);

  const inspectedDay = hoveredDay ?? selectedDay;
  const years = useMemo(() => {
    const set = new Set<number>([...model.availableYears, model.year]);
    return Array.from(set).sort((a, b) => a - b);
  }, [model.availableYears, model.year]);

  const { summary, calendar, fleet, rhythm, territories } = model;
  const archetypeMeta = ARCHETYPE_CATALOG[model.archetype.id];
  const archetypeTitle = t(archetypeMeta.titleKey, archetypeMeta.defaultTitle);
  const archetypeHeadline = t(archetypeMeta.headlineKey, archetypeMeta.defaultHeadline);
  const editionName = EDITION_DEFAULT_NAMES[model.archetype.edition.id];
  const activePct = Math.round((calendar.activeDays / Math.max(1, calendar.days.length)) * 100);
  const worktreePct = Math.round(fleet.worktreeRate * 100);
  const weekendPct = Math.round(rhythm.weekendShare * 100);
  const mergePct =
    summary.totalPrs > 0 ? Math.round((summary.mergedPrs / summary.totalPrs) * 100) : 0;
  const cachePct =
    summary.totalTokens > 0 ? Math.round((summary.cacheReadTokens / summary.totalTokens) * 100) : 0;
  const topWeekday = WEEKDAY_LABELS[resolveTopWeekdayIndex(rhythm.weekday)] ?? 'Wednesday';
  const dayParts = useMemo(() => computeDayPartShares(rhythm.hourly), [rhythm.hourly]);
  const peakDayPartKey = useMemo(() => {
    let best = dayParts[0];
    for (const part of dayParts) {
      if (best && part.pct > best.pct) best = part;
    }
    return best?.key ?? 'evening';
  }, [dayParts]);
  const loudestMonth = resolveLoudestMonth(calendar.monthly, locale);
  const topAgent = fleet.agents[0] ?? null;
  const leadRepo = territories.topRepos[0] ?? null;
  const secondaryRepos = territories.topRepos.slice(1, 5);
  const dateSpanLabel = formatDateSpan(
    model.dateSpan.firstDate,
    model.dateSpan.lastDate,
    model.year,
    locale
  );

  const handleCopyMarkdown = useCallback(async () => {
    const markdown = formatAnnualReviewMarkdown(model, locale);
    try {
      await navigator.clipboard.writeText(markdown);
      setMdCopied(true);
      toast.success(t('annualReview.report.markdownCopied', 'Markdown report copied'));
      window.setTimeout(() => setMdCopied(false), 1800);
    } catch {
      toast.error(t('annualReview.report.markdownCopyError', 'Could not copy Markdown report'));
    }
  }, [locale, model, t]);

  const workspaceInitial = (model.workspaceName.trim()[0] || 'L').toUpperCase();

  const craftTelemetry = [
    {
      key: 'shell',
      icon: <Terminal size={13} strokeWidth={1.65} />,
      value: territories.shellCommands,
      label: t('annualReview.report.telemetryShell', 'Shell runs'),
    },
    {
      key: 'subagents',
      icon: <Bot size={13} strokeWidth={1.65} />,
      value: territories.subagentRuns,
      label: t('annualReview.report.telemetrySubagents', 'Subagents'),
    },
    {
      key: 'quotes',
      icon: <Quote size={13} strokeWidth={1.65} />,
      value: territories.quotesUsed,
      label: t('annualReview.report.telemetryQuotes', 'Code quotes'),
    },
    {
      key: 'approvals',
      icon: <ShieldCheck size={13} strokeWidth={1.65} />,
      value: territories.permissionApprovals,
      label: t('annualReview.report.telemetryApprovals', 'Approvals'),
    },
    {
      key: 'compactions',
      icon: <Minimize2 size={13} strokeWidth={1.65} />,
      value: territories.contextCompactions,
      label: t('annualReview.report.telemetryCompactions', 'Compactions'),
    },
    {
      key: 'scheduled',
      icon: <CalendarClock size={13} strokeWidth={1.65} />,
      value: summary.scheduledSessions,
      label: t('annualReview.report.telemetryScheduled', 'Scheduled'),
    },
  ];

  return (
    <div data-testid="annual-review-report" {...stylex.props(styles.root)}>
      <header {...stylex.props(styles.header, headerXStyle)}>
        <div {...stylex.props(styles.headerLeft)}>
          {headerLeading}
          <span aria-hidden="true" {...stylex.props(styles.brandBadge)}>
            {workspaceInitial}
          </span>
          <span {...stylex.props(styles.workspaceLabel)}>{model.workspaceName}</span>
          <span aria-hidden="true" {...stylex.props(styles.headerSlash)}>
            /
          </span>
          <span {...stylex.props(styles.headerTitle)}>
            {t('annualReview.report.breadcrumb', 'Annual Report')}
          </span>
          {isEnriching && enrichmentTotal > 0 ? (
            <span {...stylex.props(styles.enrichNote)}>
              {t('annualReview.report.enriching', 'Scanning {{done}}/{{total}}', {
                done: enrichmentDone,
                total: enrichmentTotal,
              })}
            </span>
          ) : null}
        </div>

        <div className={interactiveClassName} {...stylex.props(styles.headerRight)}>
          {years.length > 1 ? (
            <div
              role="tablist"
              aria-label={t('annualReview.report.yearPicker', 'Report year')}
              {...stylex.props(styles.segmented)}
            >
              {years.map((yr) => (
                <button
                  key={yr}
                  type="button"
                  role="tab"
                  aria-selected={yr === model.year}
                  onClick={() => onYearChange(yr)}
                  {...stylex.props(styles.segBtn, yr === model.year && styles.segBtnActive)}
                >
                  {yr}
                </button>
              ))}
            </div>
          ) : null}

          <span {...stylex.props(styles.desktopOnlyGroup)}>
            {hasWorkspaceData ? (
              <Button
                variant="ghost"
                size="small"
                onClick={() => onModeChange(mode === 'workspace' ? 'sample' : 'workspace')}
              >
                {mode === 'workspace'
                  ? t('annualReview.report.viewSample', 'Sample')
                  : t('annualReview.report.viewWorkspace', 'Your data')}
              </Button>
            ) : null}

            <Button variant="secondary" size="small" onClick={() => void handleCopyMarkdown()}>
              {mdCopied ? (
                <Check size={14} strokeWidth={1.75} />
              ) : (
                <FileText size={14} strokeWidth={1.75} />
              )}
              <span>
                {mdCopied
                  ? t('annualReview.report.copied', 'Copied')
                  : t('annualReview.report.copyMarkdown', 'Copy Markdown')}
              </span>
            </Button>
          </span>

          <Button
            variant="primary"
            size="small"
            aria-label={t('annualReview.report.shareCard', 'Share summary card')}
            onClick={() => setShareOpen(true)}
          >
            <Share size={14} strokeWidth={1.75} />
            <span {...stylex.props(styles.shareBtnText)}>
              {t('annualReview.report.shareCard', 'Share summary card')}
            </span>
          </Button>
        </div>
      </header>

      <div {...stylex.props(styles.scrollArea)}>
        <main {...stylex.props(styles.report)}>
          {mode === 'sample' ? (
            <div data-testid="annual-review-sample-banner" {...stylex.props(styles.sampleBanner)}>
              <span>
                {hasWorkspaceData
                  ? t('annualReview.report.sampleBannerWithData', 'Viewing sample showcase data.')
                  : t(
                      'annualReview.report.sampleBannerEmpty',
                      'No sessions recorded in {{year}} yet — showing a sample report.',
                      { year: model.year }
                    )}
              </span>
              {hasWorkspaceData ? (
                <Button variant="secondary" size="mini" onClick={() => onModeChange('workspace')}>
                  {t('annualReview.report.returnToWorkspace', 'Switch to your workspace')}
                </Button>
              ) : null}
            </div>
          ) : null}

          <section {...stylex.props(styles.masthead)}>
            <div {...stylex.props(styles.mastheadHero)}>
              <div>
                <div {...stylex.props(styles.metaStrip)}>
                  <span aria-hidden="true" {...stylex.props(styles.metaDot)} />
                  <span>
                    {t('annualReview.report.eyebrow', '{{year}} · {{workspace}}', {
                      year: model.year,
                      workspace: model.workspaceName,
                    })}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{dateSpanLabel}</span>
                </div>

                <h1 {...stylex.props(styles.h1)}>{archetypeHeadline}</h1>

                <p {...stylex.props(styles.lead)}>
                  You showed up on{' '}
                  <strong {...stylex.props(styles.leadStrong)}>
                    {t('annualReview.report.activeDaysCount', '{{count}} days', {
                      count: calendar.activeDays,
                    })}
                  </strong>{' '}
                  across{' '}
                  <strong {...stylex.props(styles.leadStrong)}>
                    {t('annualReview.report.sessionsCount', '{{count}} sessions', {
                      count: summary.totalSessions,
                    })}
                  </strong>
                  {topAgent ? (
                    <>
                      , most often side-by-side with{' '}
                      <strong {...stylex.props(styles.leadStrong)}>{topAgent.label}</strong>
                    </>
                  ) : null}
                  . Along the way you shaped{' '}
                  <strong {...stylex.props(styles.leadStrong)}>
                    {`+${formatCompactNumber(summary.linesAdded, locale)} / −${formatCompactNumber(summary.linesRemoved, locale)}`}
                  </strong>{' '}
                  lines
                  {summary.mergedPrs > 0 ? (
                    <>
                      {' '}
                      and landed{' '}
                      <strong {...stylex.props(styles.leadStrong)}>
                        {summary.mergedPrs} merged {summary.mergedPrs === 1 ? 'PR' : 'PRs'}
                      </strong>
                    </>
                  ) : null}
                  {calendar.peakDay ? (
                    <>
                      {' '}
                      — hitting your stride on{' '}
                      <strong {...stylex.props(styles.leadStrong)}>
                        {formatShortDate(calendar.peakDay.date, locale)}
                      </strong>
                      {calendar.longestStreak > 3 ? (
                        <>
                          {' '}
                          amid a{' '}
                          <strong {...stylex.props(styles.leadStrong)}>
                            {`${calendar.longestStreak}-day`}
                          </strong>{' '}
                          streak
                        </>
                      ) : null}
                    </>
                  ) : null}
                  .
                </p>

                {model.archetype.tags.length > 0 ? (
                  <div {...stylex.props(styles.traitRow)}>
                    {model.archetype.tags.slice(0, 3).map((tag) => (
                      <span key={tag.id} {...stylex.props(styles.traitPill)}>
                        {formatTraitTagLabel(tag)}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              <div {...stylex.props(styles.mastheadArt)}>
                <img
                  src={ANNUAL_REVIEW_WATERCOLOR_MURAL_RIGHT}
                  alt=""
                  aria-hidden="true"
                  {...stylex.props(styles.mastheadWash)}
                />
                <img
                  src={archetypeMeta.image}
                  alt={archetypeTitle}
                  {...stylex.props(styles.mastheadJelly)}
                />
                <span {...stylex.props(styles.mastheadArchetypeCaption)}>
                  {`${archetypeTitle} · ${editionName}`}
                </span>
              </div>
            </div>

            <div {...stylex.props(styles.kpiRow)}>
              <div>
                <div {...stylex.props(styles.kpiLabel)}>
                  {t('annualReview.report.sessions', 'Sessions')}
                </div>
                <div {...stylex.props(styles.kpiVal)}>
                  {formatCompactNumber(summary.totalSessions, locale)}
                </div>
                <div {...stylex.props(styles.kpiSub)}>
                  {`${summary.rootSessions} root · ${summary.delegatedSessions} delegated`}
                </div>
              </div>

              <div>
                <div {...stylex.props(styles.kpiLabel)}>
                  {t('annualReview.report.linesChanged', 'Lines changed')}
                </div>
                <div {...stylex.props(styles.kpiVal)}>
                  {formatCompactNumber(summary.linesChanged, locale)}
                </div>
                <div {...stylex.props(styles.kpiSub)}>
                  <span {...stylex.props(styles.diffAdd)}>
                    {`+${formatCompactNumber(summary.linesAdded, locale)}`}
                  </span>{' '}
                  <span {...stylex.props(styles.diffDel)}>
                    {`−${formatCompactNumber(summary.linesRemoved, locale)}`}
                  </span>
                </div>
              </div>

              <div>
                <div {...stylex.props(styles.kpiLabel)}>
                  {t('annualReview.report.pullRequests', 'Pull requests')}
                </div>
                <div {...stylex.props(styles.kpiVal)}>{summary.mergedPrs}</div>
                <div {...stylex.props(styles.kpiSub)}>
                  {summary.totalPrs > 0
                    ? `${mergePct}% merged of ${summary.totalPrs} opened`
                    : t('annualReview.report.noPrs', 'No PRs tracked')}
                </div>
              </div>

              <div>
                <div {...stylex.props(styles.kpiLabel)}>
                  {t('annualReview.report.agentRuntime', 'Agent runtime')}
                </div>
                <div {...stylex.props(styles.kpiVal)}>
                  {formatAgentHours(summary.agentActiveMs)}
                </div>
                <div {...stylex.props(styles.kpiSub)}>
                  {`Peak ${summary.peakConcurrency}× parallel · ${calendar.longestStreak}d streak`}
                </div>
              </div>
            </div>
          </section>

          {/* 01 · The rhythm of your days */}
          <section {...stylex.props(styles.chapter)}>
            <div {...stylex.props(styles.chapterHead)}>
              <div {...stylex.props(styles.chapterTitleWrap)}>
                <span {...stylex.props(styles.chapterNum)}>01</span>
                <h2 {...stylex.props(styles.h2)}>
                  {t('annualReview.report.cadenceTitle', 'The rhythm of your days')}
                </h2>
              </div>
              <span {...stylex.props(styles.chapterNote)}>
                {`${calendar.activeDays} / ${calendar.days.length} active days · ${activePct}%${loudestMonth ? ` · Loudest month: ${loudestMonth}` : ''}`}
              </span>
            </div>

            <div {...stylex.props(styles.card)}>
              <ContributionHeatmap
                days={calendar.days}
                totalWeeks={calendar.totalWeeks}
                peakDate={calendar.peakDay?.date ?? null}
                locale={locale}
                selectedDate={selectedDay?.date ?? null}
                onSelectDay={setSelectedDay}
                onHoverDay={setHoveredDay}
              />

              <div {...stylex.props(styles.heatmapFooter)}>
                <div data-testid="annual-review-day-callout" {...stylex.props(styles.peakCallout)}>
                  <Calendar size={14} strokeWidth={1.75} {...stylex.props(styles.peakIcon)} />
                  {inspectedDay ? (
                    <span>
                      <strong {...stylex.props(styles.leadStrong)}>
                        {formatShortDate(inspectedDay.date, locale)}
                      </strong>{' '}
                      · {inspectedDay.sessions}{' '}
                      {inspectedDay.sessions === 1 ? 'session' : 'sessions'} ·{' '}
                      <strong {...stylex.props(styles.leadStrong)}>
                        {inspectedDay.lines.toLocaleString(locale)}
                      </strong>{' '}
                      lines
                      {inspectedDay.topRepo ? (
                        <>
                          {' '}
                          in{' '}
                          <strong {...stylex.props(styles.leadStrong)}>
                            {inspectedDay.topRepo}
                          </strong>
                        </>
                      ) : null}
                      {inspectedDay.highlightTitle ? ` — ${inspectedDay.highlightTitle}` : ''}
                    </span>
                  ) : calendar.peakDay ? (
                    <span>
                      Busiest day:{' '}
                      <strong {...stylex.props(styles.leadStrong)}>
                        {formatShortDate(calendar.peakDay.date, locale)}
                      </strong>{' '}
                      · {calendar.peakDay.sessions}{' '}
                      {calendar.peakDay.sessions === 1 ? 'session' : 'sessions'} ·{' '}
                      <strong {...stylex.props(styles.leadStrong)}>
                        {calendar.peakDay.lines.toLocaleString(locale)}
                      </strong>{' '}
                      lines
                      {calendar.peakDay.topRepo ? (
                        <>
                          {' '}
                          in{' '}
                          <strong {...stylex.props(styles.leadStrong)}>
                            {calendar.peakDay.topRepo}
                          </strong>
                        </>
                      ) : null}
                      {calendar.peakDay.highlightTitle
                        ? ` — ${calendar.peakDay.highlightTitle}`
                        : ''}
                    </span>
                  ) : (
                    <span>
                      {t(
                        'annualReview.report.hoverDayHint',
                        'Hover or click any day to inspect activity.'
                      )}
                    </span>
                  )}
                </div>

                <div aria-hidden="true" {...stylex.props(styles.legend)}>
                  <span>{t('annualReview.report.less', 'Less')}</span>
                  {HEATMAP_LEGEND_LEVELS.map((level) => {
                    const swatch = getHeatCellFill(level);
                    return (
                      <span
                        key={level}
                        {...stylex.props(styles.legendSwatch)}
                        style={{ backgroundColor: swatch.fill, opacity: swatch.opacity }}
                      />
                    );
                  })}
                  <span>{t('annualReview.report.more', 'More')}</span>
                </div>
              </div>
            </div>
          </section>

          {/* 02 · The crew beside you */}
          <section {...stylex.props(styles.chapter)}>
            <div {...stylex.props(styles.chapterHead)}>
              <div {...stylex.props(styles.chapterTitleWrap)}>
                <span {...stylex.props(styles.chapterNum)}>02</span>
                <h2 {...stylex.props(styles.h2)}>
                  {t('annualReview.report.fleetTitle', 'The crew beside you')}
                </h2>
              </div>
              <span {...stylex.props(styles.chapterNote)}>
                {`${fleet.agents.length} ${fleet.agents.length === 1 ? 'agent' : 'agents'} · ${fleet.machines.length} ${fleet.machines.length === 1 ? 'machine' : 'machines'}${cachePct > 0 ? ` · ${cachePct}% cache hit` : ''}`}
              </span>
            </div>

            <div
              {...stylex.props(
                styles.fleetLayout,
                fleet.machines.length === 0 && fleet.models.length === 0 && styles.fleetLayoutSingle
              )}
            >
              {fleet.agents.length > 0 ? (
                <div {...stylex.props(styles.agentBentoGrid)}>
                  {fleet.agents.slice(0, 4).map((agent, index) => {
                    const pct = Math.round(agent.share * 100);
                    return (
                      <article
                        key={`${agent.cliType}:${agent.agentType}`}
                        {...stylex.props(
                          styles.agentWatermarkCard,
                          index === 0 && styles.agentWatermarkCardLead
                        )}
                      >
                        {index === 0 ? (
                          <img
                            src={ANNUAL_REVIEW_WATERCOLOR_MURAL_RIGHT}
                            alt=""
                            aria-hidden="true"
                            {...stylex.props(styles.agentLeadWash)}
                          />
                        ) : null}
                        <span
                          aria-hidden="true"
                          {...stylex.props(
                            styles.agentWatermarkBg,
                            index === 0 && styles.agentWatermarkBgLead
                          )}
                        >
                          <AgentIcon
                            cliType={toAgentCliType(agent.cliType)}
                            agentType={agent.agentType}
                            className={stylex.props(styles.agentWatermarkSvg).className}
                          />
                        </span>

                        <div {...stylex.props(styles.agentCardTop)}>
                          <span {...stylex.props(styles.agentCardPct)}>{`${pct}%`}</span>
                          <span {...stylex.props(styles.agentCardSessions)}>
                            {`${agent.sessions} ${agent.sessions === 1 ? 'session' : 'sessions'}`}
                          </span>
                        </div>

                        <div {...stylex.props(styles.agentCardInfo)}>
                          <span {...stylex.props(styles.agentCardName)}>{agent.label}</span>
                          <span {...stylex.props(styles.agentCardMeta)}>
                            {agent.topModel
                              ? `${agent.topModel} · ${formatCompactNumber(agent.lines, locale)} lines`
                              : `${formatCompactNumber(agent.lines, locale)} lines`}
                          </span>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div {...stylex.props(styles.card)}>
                  <p {...stylex.props(styles.emptyText)}>
                    {t('annualReview.report.noAgents', 'No agent sessions recorded.')}
                  </p>
                </div>
              )}

              {fleet.machines.length > 0 || fleet.models.length > 0 ? (
                <div {...stylex.props(styles.fleetSideStack)}>
                  {fleet.machines.length > 0 ? (
                    <div {...stylex.props(styles.compactRegion)}>
                      <div {...stylex.props(styles.regionHeaderRow)}>
                        <span {...stylex.props(styles.subtleTitleInline)}>
                          {t('annualReview.report.machines', 'Machines')}
                        </span>
                      </div>
                      {fleet.machines.map((machine, index) => (
                        <div
                          key={machine.machineId}
                          {...stylex.props(
                            styles.listRow,
                            index === 0 && styles.listRowFirst,
                            index === fleet.machines.length - 1 && styles.listRowLast
                          )}
                        >
                          <span {...stylex.props(styles.rowLeading)}>
                            <span aria-hidden="true" {...stylex.props(styles.rowIcon)}>
                              <MachineGlyph name={machine.name} />
                            </span>
                            <span {...stylex.props(styles.rowLabelText)}>{machine.name}</span>
                          </span>
                          <span {...stylex.props(styles.tabularVal)}>
                            {machine.sessions}{' '}
                            <span {...stylex.props(styles.muted)}>
                              {`(${Math.round(machine.share * 100)}%)`}
                            </span>
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {fleet.models.length > 0 ? (
                    <div {...stylex.props(styles.compactRegion)}>
                      <div {...stylex.props(styles.regionHeaderRow)}>
                        <span {...stylex.props(styles.subtleTitleInline)}>
                          {t('annualReview.report.topModels', 'Top models')}
                        </span>
                        {cachePct > 0 ? (
                          <span {...stylex.props(styles.regionHeaderMeta)}>
                            {t('annualReview.report.cacheHitRate', '{{percent}}% cache hit', {
                              percent: cachePct,
                            })}
                          </span>
                        ) : null}
                      </div>
                      {fleet.models.slice(0, 4).map((item, index, arr) => (
                        <div
                          key={item.modelId}
                          {...stylex.props(
                            styles.listRow,
                            index === 0 && styles.listRowFirst,
                            index === arr.length - 1 && styles.listRowLast
                          )}
                        >
                          <span {...stylex.props(styles.rowLeading)}>
                            <span aria-hidden="true" {...stylex.props(styles.rowIcon)}>
                              <Cpu size={13} strokeWidth={1.65} />
                            </span>
                            <span {...stylex.props(styles.rowLabelText)}>{item.label}</span>
                          </span>
                          <span {...stylex.props(styles.tabularVal)}>
                            {`${Math.round(item.share * 100)}%`}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </section>

          {/* 03 · When you found flow */}
          <section {...stylex.props(styles.chapter)}>
            <div {...stylex.props(styles.chapterHead)}>
              <div {...stylex.props(styles.chapterTitleWrap)}>
                <span {...stylex.props(styles.chapterNum)}>03</span>
                <h2 {...stylex.props(styles.h2)}>
                  {t('annualReview.report.rhythmTitle', 'When you found flow')}
                </h2>
              </div>
              <span {...stylex.props(styles.chapterNote)}>
                {`${CHRONOTYPE_LABELS[rhythm.chronotype]} · Most active on ${topWeekday}s`}
              </span>
            </div>

            <div {...stylex.props(styles.rhythmShell)}>
              <div {...stylex.props(styles.dialColumn)}>
                <RadialRhythmDial
                  hourly={rhythm.hourly}
                  peakHour={rhythm.peakHour}
                  peakCaption={t('annualReview.report.peakHour', 'Peak hour')}
                />
                <div aria-hidden="true" {...stylex.props(styles.dialLegend)}>
                  <span {...stylex.props(styles.dialLegendItem)}>
                    <span
                      {...stylex.props(styles.dialLegendDot)}
                      style={{ backgroundColor: 'hsl(36 65% 56%)' }}
                    />
                    <span>{t('annualReview.report.dialDay', 'Daylight')}</span>
                  </span>
                  <span {...stylex.props(styles.dialLegendItem)}>
                    <span
                      {...stylex.props(styles.dialLegendDot)}
                      style={{ backgroundColor: 'hsl(220 55% 56%)' }}
                    />
                    <span>{t('annualReview.report.dialNight', 'After dark')}</span>
                  </span>
                </div>
              </div>

              <div {...stylex.props(styles.rhythmEditorial)}>
                <div>
                  <div {...stylex.props(styles.chronoTitleRow)}>
                    <h3 {...stylex.props(styles.chronoTitle)}>
                      {CHRONOTYPE_LABELS[rhythm.chronotype]}
                    </h3>
                    <span {...stylex.props(styles.chronoPeakPill)}>
                      {formatHourRange(rhythm.peakHour)}
                    </span>
                  </div>
                  <p {...stylex.props(styles.chronoCopy)}>{CHRONOTYPE_STORY[rhythm.chronotype]}</p>
                </div>

                <div {...stylex.props(styles.dayArcWrap)}>
                  <div {...stylex.props(styles.dayArcBar)}>
                    {dayParts.map((part) => (
                      <span
                        key={part.key}
                        style={{
                          width: `${Math.max(3, part.pct)}%`,
                          backgroundColor: DAY_PART_COLORS[part.key],
                          opacity: part.key === peakDayPartKey ? 0.92 : 0.42,
                        }}
                      />
                    ))}
                  </div>
                  <div {...stylex.props(styles.dayArcLabels)}>
                    {dayParts.map((part) => {
                      const label =
                        part.key === 'morning'
                          ? t('annualReview.report.partMorning', 'Morning')
                          : part.key === 'afternoon'
                            ? t('annualReview.report.partAfternoon', 'Afternoon')
                            : part.key === 'evening'
                              ? t('annualReview.report.partEvening', 'Evening')
                              : t('annualReview.report.partNight', 'Night');
                      const isPeak = part.key === peakDayPartKey;
                      return (
                        <span key={part.key} {...stylex.props(styles.dayArcLabelItem)}>
                          <span
                            aria-hidden="true"
                            {...stylex.props(styles.dialLegendDot)}
                            style={{
                              backgroundColor: DAY_PART_COLORS[part.key],
                              opacity: isPeak ? 0.95 : 0.5,
                            }}
                          />
                          <span>{label}</span>
                          <span {...stylex.props(isPeak && styles.dayArcValStrong)}>
                            {`${part.pct}%`}
                          </span>
                        </span>
                      );
                    })}
                  </div>
                </div>

                <div {...stylex.props(styles.weeklyBlock)}>
                  <div {...stylex.props(styles.regionHeaderRow)}>
                    <span {...stylex.props(styles.subtleTitleInline)}>
                      {t('annualReview.report.weekdayCadence', 'Weekly cadence')}
                    </span>
                    <span {...stylex.props(styles.regionHeaderMeta)}>
                      {`${weekendPct}% ${t('annualReview.report.weekendShare', 'weekend')}`}
                    </span>
                  </div>
                  <WeekdayRhythmBars weekday={rhythm.weekday} />
                </div>

                <div {...stylex.props(styles.flowFactsRow)}>
                  <div {...stylex.props(styles.flowFact)}>
                    <span {...stylex.props(styles.flowFactVal)}>{`${worktreePct}%`}</span>
                    <span {...stylex.props(styles.flowFactLabel)}>
                      {t('annualReview.report.worktreeIsolation', 'In worktrees')}
                    </span>
                  </div>
                  <div {...stylex.props(styles.flowFact)}>
                    <span {...stylex.props(styles.flowFactVal)}>
                      {`${fleet.maxBranchFanout} ${fleet.maxBranchFanout === 1 ? 'branch' : 'branches'}`}
                    </span>
                    <span {...stylex.props(styles.flowFactLabel)}>
                      {t('annualReview.report.branchFanout', 'Max fanout')}
                    </span>
                  </div>
                  <div {...stylex.props(styles.flowFact)}>
                    <span {...stylex.props(styles.flowFactVal)}>
                      {`${summary.peakConcurrency}×`}
                    </span>
                    <span {...stylex.props(styles.flowFactLabel)}>
                      {t('annualReview.report.peakParallel', 'Peak parallel')}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* 04 · Where you left your mark */}
          <section {...stylex.props(styles.chapter, styles.chapterLast)}>
            <div {...stylex.props(styles.chapterHead)}>
              <div {...stylex.props(styles.chapterTitleWrap)}>
                <span {...stylex.props(styles.chapterNum)}>04</span>
                <h2 {...stylex.props(styles.h2)}>
                  {t('annualReview.report.reposTitle', 'Where you left your mark')}
                </h2>
              </div>
              <span {...stylex.props(styles.chapterNote)}>
                {`${formatCompactNumber(summary.totalTokens, locale)} tokens · ${summary.turnCount.toLocaleString(locale)} turns`}
              </span>
            </div>

            <div {...stylex.props(styles.territoryLayout)}>
              <div {...stylex.props(styles.repoPanel)}>
                {leadRepo ? (
                  <>
                    {(() => {
                      const sharePct = Math.round(leadRepo.share * 100);
                      const { owner, repo } = splitRepoFullName(leadRepo.fullName);
                      return (
                        <div {...stylex.props(styles.leadRepoBlock)}>
                          <FolderGit2
                            size={72}
                            strokeWidth={1.3}
                            aria-hidden="true"
                            {...stylex.props(styles.leadRepoWatermark)}
                          />
                          <div {...stylex.props(styles.leadRepoTop)}>
                            <span {...stylex.props(styles.leadRepoEyebrow)}>
                              {t('annualReview.report.homeBase', 'Home base')}
                            </span>
                            <span {...stylex.props(styles.repoShareBig)}>{`${sharePct}%`}</span>
                          </div>
                          <div {...stylex.props(styles.leadRepoName)} title={leadRepo.fullName}>
                            {owner ? (
                              <span {...stylex.props(styles.repoOwnerText)}>{`${owner}/`}</span>
                            ) : null}
                            {repo}
                          </div>
                          <div {...stylex.props(styles.meterTrack)}>
                            <span
                              {...stylex.props(styles.meterFillPrimary)}
                              style={{ width: `${Math.max(4, sharePct)}%` }}
                            />
                          </div>
                          <div {...stylex.props(styles.repoMetaRow)}>
                            <span {...stylex.props(styles.repoMetaItem)}>
                              <strong {...stylex.props(styles.repoMetaStrong)}>
                                {leadRepo.sessions}
                              </strong>{' '}
                              {leadRepo.sessions === 1 ? 'session' : 'sessions'}
                            </span>
                            <span {...stylex.props(styles.repoMetaItem)}>
                              <strong {...stylex.props(styles.repoMetaStrong)}>
                                {formatCompactNumber(leadRepo.lines, locale)}
                              </strong>{' '}
                              lines
                            </span>
                            {leadRepo.mergedPrs > 0 ? (
                              <span {...stylex.props(styles.repoMetaItem)}>
                                <GitMerge size={12} strokeWidth={1.75} />
                                <strong {...stylex.props(styles.repoMetaStrong)}>
                                  {leadRepo.mergedPrs}
                                </strong>{' '}
                                {leadRepo.mergedPrs === 1 ? 'PR' : 'PRs'}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      );
                    })()}

                    {secondaryRepos.length > 0 ? (
                      <div {...stylex.props(styles.secondaryRepoList)}>
                        {secondaryRepos.map((repo, index) => {
                          const sharePct = Math.round(repo.share * 100);
                          const { owner, repo: repoShort } = splitRepoFullName(repo.fullName);
                          return (
                            <div
                              key={repo.fullName}
                              {...stylex.props(
                                styles.secondaryRepoRow,
                                index === 0 && styles.secondaryRepoRowFirst,
                                index === secondaryRepos.length - 1 && styles.secondaryRepoRowLast
                              )}
                            >
                              <span
                                {...stylex.props(styles.secondaryRepoName)}
                                title={repo.fullName}
                              >
                                {owner ? (
                                  <span {...stylex.props(styles.repoOwnerText)}>{`${owner}/`}</span>
                                ) : null}
                                {repoShort}
                              </span>
                              <span {...stylex.props(styles.secondaryRepoStats)}>
                                <span>{`${formatCompactNumber(repo.lines, locale)} lines`}</span>
                                {repo.mergedPrs > 0 ? <span>{`${repo.mergedPrs} PRs`}</span> : null}
                                <strong {...stylex.props(styles.repoMetaStrong)}>
                                  {`${sharePct}%`}
                                </strong>
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <p {...stylex.props(styles.emptyText)}>
                    {t(
                      'annualReview.report.noRepos',
                      'No linked repositories recorded in this year.'
                    )}
                  </p>
                )}
              </div>

              <div {...stylex.props(styles.territorySideStack)}>
                {territories.longestSessionTitle ? (
                  <div {...stylex.props(styles.signatureCard)}>
                    <span {...stylex.props(styles.signatureEyebrow)}>
                      {t('annualReview.report.deepestSession', 'Deepest session')}
                    </span>
                    <p {...stylex.props(styles.signatureTitle)}>
                      {`“${territories.longestSessionTitle}”`}
                    </p>
                    <span {...stylex.props(styles.signatureMeta)}>
                      {`${territories.longestSessionLines.toLocaleString(locale)} lines changed${calendar.peakDay ? ` · ${formatShortDate(calendar.peakDay.date, locale)}` : ''}`}
                    </span>
                  </div>
                ) : null}

                <div {...stylex.props(styles.telemetryGrid)}>
                  {craftTelemetry.map((item) => (
                    <div key={item.key} {...stylex.props(styles.telemetryTile)}>
                      <span aria-hidden="true" {...stylex.props(styles.telemetryIcon)}>
                        {item.icon}
                      </span>
                      <div>
                        <div {...stylex.props(styles.telemetryVal)}>
                          {formatCompactNumber(item.value, locale)}
                        </div>
                        <div {...stylex.props(styles.telemetryLabel)}>{item.label}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div {...stylex.props(styles.closingBand)}>
              <div {...stylex.props(styles.closingCopy)}>
                <strong {...stylex.props(styles.closingTitle)}>
                  {t('annualReview.report.exportTitle', 'Keep a copy of your year')}
                </strong>
                {t(
                  'annualReview.report.exportSubtitle',
                  'Every number is computed locally from your workspace history — nothing leaves your machine.'
                )}
              </div>
              <div {...stylex.props(styles.closingActions)}>
                <Button variant="secondary" size="small" onClick={() => setShareOpen(true)}>
                  <Download size={14} strokeWidth={1.75} />
                  <span>{t('annualReview.report.downloadCard', 'Download PNG card')}</span>
                </Button>
                <Button variant="primary" size="small" onClick={() => void handleCopyMarkdown()}>
                  {mdCopied ? (
                    <Check size={14} strokeWidth={1.75} />
                  ) : (
                    <Copy size={14} strokeWidth={1.75} />
                  )}
                  <span>
                    {mdCopied
                      ? t('annualReview.report.copied', 'Copied')
                      : t('annualReview.report.copyMarkdownReport', 'Copy Markdown report')}
                  </span>
                </Button>
              </div>
            </div>
          </section>
        </main>
      </div>

      <AnnualReviewShareDialog
        open={shareOpen}
        onOpenChange={setShareOpen}
        model={model}
        locale={locale}
      />
    </div>
  );
}
