import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Calendar,
  CalendarDays,
  Check,
  Clock,
  Copy,
  Cpu,
  Download,
  FileText,
  FolderGit2,
  GitBranch,
  GitFork,
  GitMerge,
  Laptop,
  Layers,
  Monitor,
  Plug,
  Server,
  Share,
  Sun,
  Wrench,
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
  HourlyRhythmChart,
  getHeatCellFill,
} from './annual-review-charts';
import { AnnualReviewShareDialog } from './annual-review-share-card';
import {
  ANNUAL_REVIEW_WATERCOLOR_MURAL_RIGHT,
  ARCHETYPE_CATALOG,
  EDITION_DEFAULT_NAMES,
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

function MachineGlyph({ name }: { readonly name: string }) {
  const lower = name.toLowerCase();
  if (/macbook|laptop|air|notebook/.test(lower)) {
    return <Laptop size={15} strokeWidth={1.65} />;
  }
  if (/linux|vm|server|cloud|runner|docker|box|ec2/.test(lower)) {
    return <Server size={15} strokeWidth={1.65} />;
  }
  return <Monitor size={15} strokeWidth={1.65} />;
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
    maxWidth: '780px',
    marginInline: 'auto',
    paddingBlock: '40px 64px',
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
    paddingBottom: space[8],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  mastheadHero: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'minmax(0, 1fr) 156px',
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
    inset: '-22px -28px -10px -18px',
    width: 'calc(100% + 46px)',
    height: 'calc(100% + 32px)',
    objectFit: 'cover',
    objectPosition: 'right center',
    borderRadius: '28px',
    opacity: 0.42,
    pointerEvents: 'none',
    userSelect: 'none',
    maskImage: 'radial-gradient(ellipse 72% 72% at 54% 48%, #000 32%, transparent 74%)',
    WebkitMaskImage: 'radial-gradient(ellipse 72% 72% at 54% 48%, #000 32%, transparent 74%)',
  },
  mastheadJelly: {
    position: 'relative',
    width: '138px',
    height: '138px',
    objectFit: 'contain',
    pointerEvents: 'none',
    userSelect: 'none',
    filter: 'drop-shadow(0 8px 16px rgba(34, 72, 128, 0.14))',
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
    gap: '10px',
    fontFamily: 'var(--font-mono)',
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    marginBottom: '14px',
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
    fontSize: 'clamp(28px, 4.5vw, 38px)',
    lineHeight: 1.1,
    fontWeight: 600,
    letterSpacing: '-0.03em',
    color: colors.label,
  },
  lead: {
    margin: '16px 0 0',
    fontSize: '16px',
    lineHeight: 1.6,
    color: colors.secondaryLabel,
    maxWidth: '660px',
  },
  leadStrong: {
    color: colors.label,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
  },
  leadMono: {
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
    fontWeight: 500,
  },
  kpiRow: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'repeat(4, minmax(0, 1fr))',
      '@media (max-width: 640px)': 'repeat(2, minmax(0, 1fr))',
    },
    gap: space[4],
    marginTop: '28px',
    paddingTop: space[6],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  kpiLabel: {
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    marginBottom: '4px',
  },
  kpiVal: {
    fontSize: '28px',
    lineHeight: 1.15,
    fontWeight: 600,
    letterSpacing: '-0.03em',
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
  },
  kpiSub: {
    marginTop: '4px',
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
    paddingBlock: '36px',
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
    marginBottom: '18px',
  },
  chapterTitleWrap: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[3],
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
    padding: '20px',
  },
  region: {
    backgroundColor: colors.secondaryBackground,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    padding: '14px 16px',
  },
  heatmapFooter: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    marginTop: '14px',
    paddingTop: '14px',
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
  fleetLayout: {
    display: 'grid',
    gridTemplateColumns: {
      default: '1.22fr 1fr',
      '@media (max-width: 680px)': '1fr',
    },
    gap: space[3],
    alignItems: 'stretch',
  },
  fleetLayoutSingle: {
    gridTemplateColumns: '1fr',
  },
  fleetCard: {
    backgroundColor: colors.elevatedBackground,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    boxShadow: shadow.card,
    padding: '16px 18px',
    display: 'flex',
    flexDirection: 'column',
  },
  fleetSideStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    minWidth: 0,
  },
  compactRegion: {
    backgroundColor: colors.secondaryBackground,
    borderRadius: radius.medium,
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
  agentRows: {
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    justifyContent: 'space-between',
  },
  agentRow: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr) auto',
    alignItems: 'center',
    gap: '10px',
    paddingBlock: '9px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  agentRowFirst: {
    paddingTop: 0,
  },
  agentRowLast: {
    paddingBottom: 0,
    borderBottomWidth: 0,
  },
  agentIconTile: {
    width: '28px',
    height: '28px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    color: colors.label,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  agentIconSvg: {
    width: '15px',
    height: '15px',
  },
  agentMain: {
    display: 'flex',
    flexDirection: 'column',
    gap: '5px',
    minWidth: 0,
  },
  agentHeading: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '6px',
    minWidth: 0,
  },
  agentName: {
    fontSize: text.subheadlineSize,
    fontWeight: 500,
    color: colors.label,
    whiteSpace: 'nowrap',
  },
  agentModel: {
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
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
    backgroundColor: colors.accent,
  },
  meterFillSecondary: {
    display: 'block',
    height: '100%',
    borderRadius: radius.full,
    backgroundColor: colors.gray2,
  },
  agentMetrics: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: '1px',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  agentShareVal: {
    fontSize: text.subheadlineSize,
    fontWeight: 600,
    color: colors.label,
  },
  agentSessionCount: {
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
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
    paddingBlock: '6px',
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
    gap: space[2],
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
  cacheFooter: {
    marginTop: space[3],
    paddingTop: '10px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    fontSize: text.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  rhythmGrid: {
    display: 'grid',
    gridTemplateColumns: {
      default: '1.38fr 1fr',
      '@media (max-width: 680px)': '1fr',
    },
    gap: space[4],
    alignItems: 'stretch',
  },
  rhythmCard: {
    backgroundColor: colors.elevatedBackground,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    boxShadow: shadow.card,
    padding: '16px 18px',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
  },
  statRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingBlock: '11px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    fontSize: text.subheadlineSize,
  },
  statRowFirst: {
    paddingTop: '2px',
  },
  statRowLast: {
    paddingBottom: '2px',
    borderBottomWidth: 0,
  },
  statRowLeading: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '9px',
    color: colors.secondaryLabel,
    minWidth: 0,
  },
  statRowIcon: {
    color: colors.tertiaryLabel,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  statRowVal: {
    fontWeight: 500,
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  repoGrid: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'repeat(2, minmax(0, 1fr))',
      '@media (max-width: 640px)': '1fr',
    },
    gap: space[3],
  },
  repoCard: {
    backgroundColor: colors.elevatedBackground,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    boxShadow: shadow.card,
    padding: '14px 16px',
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    minWidth: 0,
  },
  repoCardTop: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  repoTitleWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    minWidth: 0,
  },
  repoIcon: {
    color: colors.secondaryLabel,
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
  },
  repoNameText: {
    fontSize: text.bodySize,
    fontWeight: 600,
    letterSpacing: '-0.015em',
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  repoOwnerText: {
    fontWeight: 400,
    color: colors.tertiaryLabel,
  },
  repoShareBadge: {
    fontSize: text.subheadlineSize,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
    flexShrink: 0,
  },
  repoMetaRow: {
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
  craftLedger: {
    marginTop: space[3],
    backgroundColor: colors.secondaryBackground,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    padding: '12px 16px',
    display: 'flex',
    flexDirection: 'column',
  },
  craftRow: {
    display: 'grid',
    gridTemplateColumns: {
      default: '124px minmax(0, 1fr)',
      '@media (max-width: 560px)': '1fr',
    },
    alignItems: 'center',
    gap: space[2],
    paddingBlock: '9px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  craftRowFirst: {
    paddingTop: '2px',
  },
  craftRowLast: {
    paddingBottom: '2px',
    borderBottomWidth: 0,
  },
  craftRowLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '7px',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  craftPills: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '6px',
  },
  craftPill: {
    display: 'inline-flex',
    alignItems: 'baseline',
    gap: '6px',
    padding: '3px 9px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    fontSize: text.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
  },
  craftPillName: {
    fontWeight: 500,
  },
  craftPillCount: {
    color: colors.tertiaryLabel,
  },
  closingBand: {
    marginTop: space[8],
    paddingBlock: '18px',
    paddingInline: '20px',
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
  const editionName = EDITION_DEFAULT_NAMES[model.archetype.edition.id];
  const activePct = Math.round((calendar.activeDays / Math.max(1, calendar.days.length)) * 100);
  const worktreePct = Math.round(fleet.worktreeRate * 100);
  const weekendPct = Math.round(rhythm.weekendShare * 100);
  const mergePct =
    summary.totalPrs > 0 ? Math.round((summary.mergedPrs / summary.totalPrs) * 100) : 0;
  const cachePct =
    summary.totalTokens > 0 ? Math.round((summary.cacheReadTokens / summary.totalTokens) * 100) : 0;
  const topWeekday = WEEKDAY_LABELS[resolveTopWeekdayIndex(rhythm.weekday)] ?? 'Wednesday';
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
  const hasCraftItems =
    territories.topTools.length > 0 ||
    territories.topMcpServers.length > 0 ||
    territories.topSkills.length > 0;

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
                    {t('annualReview.report.eyebrow', '{{year}} ANNUAL REPORT', {
                      year: model.year,
                    })}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{dateSpanLabel.toUpperCase()}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {mode === 'sample'
                      ? t('annualReview.report.sourceSample', 'SAMPLE PREVIEW')
                      : t('annualReview.report.sourceWorkspace', 'LOCAL WORKSPACE')}
                  </span>
                </div>

                <h1 {...stylex.props(styles.h1)}>
                  {t('annualReview.report.title', 'Your year in Lody')}
                </h1>

                <p {...stylex.props(styles.lead)}>
                  Across{' '}
                  <strong {...stylex.props(styles.leadStrong)}>
                    {t('annualReview.report.activeDaysCount', '{{count}} active days', {
                      count: calendar.activeDays,
                    })}
                  </strong>{' '}
                  and{' '}
                  <strong {...stylex.props(styles.leadStrong)}>
                    {t('annualReview.report.sessionsCount', '{{count}} sessions', {
                      count: summary.totalSessions,
                    })}
                  </strong>
                  , you shipped{' '}
                  <strong {...stylex.props(styles.leadMono)}>
                    {`+${formatCompactNumber(summary.linesAdded, locale)} / −${formatCompactNumber(summary.linesRemoved, locale)}`}
                  </strong>{' '}
                  lines
                  {summary.mergedPrs > 0 ? (
                    <>
                      {' '}
                      and merged{' '}
                      <strong {...stylex.props(styles.leadStrong)}>
                        {summary.mergedPrs} pull {summary.mergedPrs === 1 ? 'request' : 'requests'}
                      </strong>
                    </>
                  ) : null}
                  .{' '}
                  {worktreePct > 0 ? (
                    <>
                      <strong {...stylex.props(styles.leadStrong)}>{`${worktreePct}%`}</strong> of
                      your work ran in isolated git worktrees
                      {summary.peakConcurrency > 1 ? (
                        <>
                          , peaking at{' '}
                          <strong {...stylex.props(styles.leadStrong)}>
                            {`${summary.peakConcurrency} parallel sessions`}
                          </strong>
                        </>
                      ) : null}
                      {calendar.longestStreak > 1 ? (
                        <>
                          {' '}
                          with a{' '}
                          <strong {...stylex.props(styles.leadStrong)}>
                            {`${calendar.longestStreak}-day`}
                          </strong>{' '}
                          longest streak
                        </>
                      ) : null}
                      .
                    </>
                  ) : null}
                </p>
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

          {/* 01 · Cadence & activity */}
          <section {...stylex.props(styles.chapter)}>
            <div {...stylex.props(styles.chapterHead)}>
              <div {...stylex.props(styles.chapterTitleWrap)}>
                <span {...stylex.props(styles.chapterNum)}>01</span>
                <h2 {...stylex.props(styles.h2)}>
                  {t('annualReview.report.cadenceTitle', 'Cadence & activity')}
                </h2>
              </div>
              <span {...stylex.props(styles.chapterNote)}>
                {`${calendar.activeDays} / ${calendar.days.length} active days · ${activePct}% of the year`}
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
                      <strong {...stylex.props(styles.leadMono)}>
                        {formatShortDate(inspectedDay.date, locale)}
                      </strong>{' '}
                      — {inspectedDay.sessions}{' '}
                      {inspectedDay.sessions === 1 ? 'session' : 'sessions'},{' '}
                      <strong {...stylex.props(styles.leadMono)}>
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
                      {inspectedDay.highlightTitle ? ` (“${inspectedDay.highlightTitle}”)` : ''}.
                    </span>
                  ) : calendar.peakDay ? (
                    <span>
                      Busiest day:{' '}
                      <strong {...stylex.props(styles.leadMono)}>
                        {formatShortDate(calendar.peakDay.date, locale)}
                      </strong>{' '}
                      — {calendar.peakDay.sessions}{' '}
                      {calendar.peakDay.sessions === 1 ? 'session' : 'sessions'},{' '}
                      <strong {...stylex.props(styles.leadMono)}>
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
                        ? ` (“${calendar.peakDay.highlightTitle}”)`
                        : ''}
                      .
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

          {/* 02 · Agent fleet & machines */}
          <section {...stylex.props(styles.chapter)}>
            <div {...stylex.props(styles.chapterHead)}>
              <div {...stylex.props(styles.chapterTitleWrap)}>
                <span {...stylex.props(styles.chapterNum)}>02</span>
                <h2 {...stylex.props(styles.h2)}>
                  {t('annualReview.report.fleetTitle', 'Agent fleet & machines')}
                </h2>
              </div>
              <span {...stylex.props(styles.chapterNote)}>
                {`${fleet.agents.length} ${fleet.agents.length === 1 ? 'agent' : 'agents'} · ${fleet.machines.length} ${fleet.machines.length === 1 ? 'machine' : 'machines'}${cachePct > 0 ? ` · ${cachePct}% cache hit rate` : ''}`}
              </span>
            </div>

            <div
              {...stylex.props(
                styles.fleetLayout,
                fleet.machines.length === 0 && fleet.models.length === 0 && styles.fleetLayoutSingle
              )}
            >
              <div {...stylex.props(styles.fleetCard)}>
                <div {...stylex.props(styles.subtleTitle)}>
                  {t('annualReview.report.agentsByShare', 'Agents by session share')}
                </div>
                {fleet.agents.length > 0 ? (
                  <div {...stylex.props(styles.agentRows)}>
                    {fleet.agents.map((agent, index) => {
                      const pct = Math.round(agent.share * 100);
                      return (
                        <div
                          key={`${agent.cliType}:${agent.agentType}`}
                          {...stylex.props(
                            styles.agentRow,
                            index === 0 && styles.agentRowFirst,
                            index === fleet.agents.length - 1 && styles.agentRowLast
                          )}
                        >
                          <span aria-hidden="true" {...stylex.props(styles.agentIconTile)}>
                            <AgentIcon
                              cliType={toAgentCliType(agent.cliType)}
                              agentType={agent.agentType}
                              className={stylex.props(styles.agentIconSvg).className}
                            />
                          </span>
                          <div {...stylex.props(styles.agentMain)}>
                            <div {...stylex.props(styles.agentHeading)}>
                              <span {...stylex.props(styles.agentName)}>{agent.label}</span>
                              {agent.topModel ? (
                                <span {...stylex.props(styles.agentModel)}>{agent.topModel}</span>
                              ) : null}
                            </div>
                            <div {...stylex.props(styles.meterTrack)}>
                              <span
                                {...stylex.props(
                                  index === 0 ? styles.meterFillPrimary : styles.meterFillSecondary
                                )}
                                style={{ width: `${Math.max(4, pct)}%` }}
                              />
                            </div>
                          </div>
                          <div {...stylex.props(styles.agentMetrics)}>
                            <span {...stylex.props(styles.agentShareVal)}>{`${pct}%`}</span>
                            <span {...stylex.props(styles.agentSessionCount)}>
                              {agent.sessions}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p {...stylex.props(styles.emptyText)}>
                    {t('annualReview.report.noAgents', 'No agent sessions recorded.')}
                  </p>
                )}
              </div>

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

          {/* 03 · Working rhythm */}
          <section {...stylex.props(styles.chapter)}>
            <div {...stylex.props(styles.chapterHead)}>
              <div {...stylex.props(styles.chapterTitleWrap)}>
                <span {...stylex.props(styles.chapterNum)}>03</span>
                <h2 {...stylex.props(styles.h2)}>
                  {t('annualReview.report.rhythmTitle', 'Working rhythm')}
                </h2>
              </div>
              <span {...stylex.props(styles.chapterNote)}>
                {`${CHRONOTYPE_LABELS[rhythm.chronotype]} · Peak hour ${String(rhythm.peakHour).padStart(2, '0')}:00`}
              </span>
            </div>

            <div {...stylex.props(styles.rhythmGrid)}>
              <div {...stylex.props(styles.card)}>
                <div {...stylex.props(styles.subtleTitle)}>
                  {t('annualReview.report.hourlySubtitle', 'Turns across the 24-hour clock')}
                </div>
                <HourlyRhythmChart
                  hourly={rhythm.hourly}
                  peakHour={rhythm.peakHour}
                  peakLabel={`Peak ${String(rhythm.peakHour).padStart(2, '0')}:00`}
                />
              </div>

              <div {...stylex.props(styles.rhythmCard)}>
                <div {...stylex.props(styles.statRow, styles.statRowFirst)}>
                  <span {...stylex.props(styles.statRowLeading)}>
                    <span aria-hidden="true" {...stylex.props(styles.statRowIcon)}>
                      <Clock size={15} strokeWidth={1.65} />
                    </span>
                    <span>{t('annualReview.report.peakHour', 'Peak hour')}</span>
                  </span>
                  <span {...stylex.props(styles.statRowVal)}>
                    {formatHourRange(rhythm.peakHour)}
                  </span>
                </div>
                <div {...stylex.props(styles.statRow)}>
                  <span {...stylex.props(styles.statRowLeading)}>
                    <span aria-hidden="true" {...stylex.props(styles.statRowIcon)}>
                      <CalendarDays size={15} strokeWidth={1.65} />
                    </span>
                    <span>{t('annualReview.report.topWeekday', 'Most active weekday')}</span>
                  </span>
                  <span {...stylex.props(styles.statRowVal)}>{topWeekday}</span>
                </div>
                <div {...stylex.props(styles.statRow)}>
                  <span {...stylex.props(styles.statRowLeading)}>
                    <span aria-hidden="true" {...stylex.props(styles.statRowIcon)}>
                      <Sun size={15} strokeWidth={1.65} />
                    </span>
                    <span>{t('annualReview.report.weekendShare', 'Weekend share')}</span>
                  </span>
                  <span {...stylex.props(styles.statRowVal)}>{`${weekendPct}%`}</span>
                </div>
                <div {...stylex.props(styles.statRow)}>
                  <span {...stylex.props(styles.statRowLeading)}>
                    <span aria-hidden="true" {...stylex.props(styles.statRowIcon)}>
                      <GitBranch size={15} strokeWidth={1.65} />
                    </span>
                    <span>{t('annualReview.report.worktreeIsolation', 'Worktree isolation')}</span>
                  </span>
                  <span {...stylex.props(styles.statRowVal)}>{`${worktreePct}% of sessions`}</span>
                </div>
                <div {...stylex.props(styles.statRow, styles.statRowLast)}>
                  <span {...stylex.props(styles.statRowLeading)}>
                    <span aria-hidden="true" {...stylex.props(styles.statRowIcon)}>
                      <GitFork size={15} strokeWidth={1.65} />
                    </span>
                    <span>{t('annualReview.report.branchFanout', 'Max branch fanout')}</span>
                  </span>
                  <span {...stylex.props(styles.statRowVal)}>
                    {`${fleet.maxBranchFanout} ${fleet.maxBranchFanout === 1 ? 'branch' : 'branches'}`}
                  </span>
                </div>
              </div>
            </div>
          </section>

          {/* 04 · Repositories & craft */}
          <section {...stylex.props(styles.chapter, styles.chapterLast)}>
            <div {...stylex.props(styles.chapterHead)}>
              <div {...stylex.props(styles.chapterTitleWrap)}>
                <span {...stylex.props(styles.chapterNum)}>04</span>
                <h2 {...stylex.props(styles.h2)}>
                  {t('annualReview.report.reposTitle', 'Repositories & craft')}
                </h2>
              </div>
              <span {...stylex.props(styles.chapterNote)}>
                {`${formatCompactNumber(summary.totalTokens, locale)} tokens · ${summary.turnCount.toLocaleString(locale)} turns`}
              </span>
            </div>

            {territories.topRepos.length > 0 ? (
              <div {...stylex.props(styles.repoGrid)}>
                {territories.topRepos.map((repo, index) => {
                  const sharePct = Math.round(repo.share * 100);
                  const { owner, repo: repoShort } = splitRepoFullName(repo.fullName);
                  return (
                    <article key={repo.fullName} {...stylex.props(styles.repoCard)}>
                      <div {...stylex.props(styles.repoCardTop)}>
                        <span {...stylex.props(styles.repoTitleWrap)}>
                          <span aria-hidden="true" {...stylex.props(styles.repoIcon)}>
                            <FolderGit2 size={15} strokeWidth={1.65} />
                          </span>
                          <span {...stylex.props(styles.repoNameText)} title={repo.fullName}>
                            {owner ? (
                              <span {...stylex.props(styles.repoOwnerText)}>{`${owner}/`}</span>
                            ) : null}
                            {repoShort}
                          </span>
                        </span>
                        <span {...stylex.props(styles.repoShareBadge)}>{`${sharePct}%`}</span>
                      </div>

                      <div {...stylex.props(styles.meterTrack)}>
                        <span
                          {...stylex.props(
                            index === 0 ? styles.meterFillPrimary : styles.meterFillSecondary
                          )}
                          style={{ width: `${Math.max(4, sharePct)}%` }}
                        />
                      </div>

                      <div {...stylex.props(styles.repoMetaRow)}>
                        <span {...stylex.props(styles.repoMetaItem)}>
                          <strong {...stylex.props(styles.repoMetaStrong)}>{repo.sessions}</strong>{' '}
                          {repo.sessions === 1 ? 'session' : 'sessions'}
                        </span>
                        <span {...stylex.props(styles.repoMetaItem)}>
                          <strong {...stylex.props(styles.repoMetaStrong)}>
                            {formatCompactNumber(repo.lines, locale)}
                          </strong>{' '}
                          lines
                        </span>
                        {repo.mergedPrs > 0 ? (
                          <span {...stylex.props(styles.repoMetaItem)}>
                            <GitMerge size={12} strokeWidth={1.75} />
                            <strong {...stylex.props(styles.repoMetaStrong)}>
                              {repo.mergedPrs}
                            </strong>{' '}
                            {repo.mergedPrs === 1 ? 'PR' : 'PRs'}
                          </span>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div {...stylex.props(styles.card)}>
                <p {...stylex.props(styles.emptyText)}>
                  {t(
                    'annualReview.report.noRepos',
                    'No linked repositories recorded in this year.'
                  )}
                </p>
              </div>
            )}

            {hasCraftItems ? (
              <div {...stylex.props(styles.craftLedger)}>
                {territories.topTools.length > 0 ? (
                  <div
                    {...stylex.props(
                      styles.craftRow,
                      styles.craftRowFirst,
                      territories.topMcpServers.length === 0 &&
                        territories.topSkills.length === 0 &&
                        styles.craftRowLast
                    )}
                  >
                    <span {...stylex.props(styles.craftRowLabel)}>
                      <Wrench size={13} strokeWidth={1.65} />
                      <span>{t('annualReview.report.topTools', 'Top tools')}</span>
                    </span>
                    <div {...stylex.props(styles.craftPills)}>
                      {territories.topTools.slice(0, 5).map((item) => (
                        <span key={item.name} {...stylex.props(styles.craftPill)}>
                          <span {...stylex.props(styles.craftPillName)}>{item.name}</span>
                          <span {...stylex.props(styles.craftPillCount)}>
                            {item.count.toLocaleString(locale)}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                {territories.topMcpServers.length > 0 ? (
                  <div
                    {...stylex.props(
                      styles.craftRow,
                      territories.topTools.length === 0 && styles.craftRowFirst,
                      territories.topSkills.length === 0 && styles.craftRowLast
                    )}
                  >
                    <span {...stylex.props(styles.craftRowLabel)}>
                      <Plug size={13} strokeWidth={1.65} />
                      <span>{t('annualReview.report.mcpServers', 'MCP servers')}</span>
                    </span>
                    <div {...stylex.props(styles.craftPills)}>
                      {territories.topMcpServers.slice(0, 5).map((item) => (
                        <span key={item.name} {...stylex.props(styles.craftPill)}>
                          <span {...stylex.props(styles.craftPillName)}>{item.name}</span>
                          <span {...stylex.props(styles.craftPillCount)}>
                            {item.count.toLocaleString(locale)}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                {territories.topSkills.length > 0 ? (
                  <div
                    {...stylex.props(
                      styles.craftRow,
                      territories.topTools.length === 0 &&
                        territories.topMcpServers.length === 0 &&
                        styles.craftRowFirst,
                      styles.craftRowLast
                    )}
                  >
                    <span {...stylex.props(styles.craftRowLabel)}>
                      <Layers size={13} strokeWidth={1.65} />
                      <span>{t('annualReview.report.skillsInvoked', 'Skills invoked')}</span>
                    </span>
                    <div {...stylex.props(styles.craftPills)}>
                      {territories.topSkills.slice(0, 5).map((item) => (
                        <span key={item.name} {...stylex.props(styles.craftPill)}>
                          <span {...stylex.props(styles.craftPillName)}>{item.name}</span>
                          <span {...stylex.props(styles.craftPillCount)}>
                            {item.count.toLocaleString(locale)}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div {...stylex.props(styles.closingBand)}>
              <div {...stylex.props(styles.closingCopy)}>
                <strong {...stylex.props(styles.closingTitle)}>
                  {t('annualReview.report.exportTitle', 'Export this report')}
                </strong>
                {t(
                  'annualReview.report.exportSubtitle',
                  'All figures are computed locally from workspace metadata and session history.'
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
