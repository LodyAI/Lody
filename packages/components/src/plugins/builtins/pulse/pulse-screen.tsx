import { useEffect, useMemo, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { ArrowRight } from 'lucide-react';
import {
  lodyQueries,
  useLody,
  useLodyQuery,
  usePluginConfig,
  type ScreenProps,
  type SessionSummary,
} from '@lody/plugin-sdk/client';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { ScrollArea } from '@lody/ui/scroll-area';
import { Select } from '@lody/ui/select';
import { Separator } from '@lody/ui/separator';
import { Spinner } from '@lody/ui/spinner';
import { Tabs } from '@lody/ui/tabs';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { toIntlLocaleOrEn } from '../../../lib/intl-locale';
import { getPulseCopy, type PulseCopy } from './copy';
import {
  buildWorkspacePulse,
  formatDurationCompact,
  formatHoursHeadline,
  formatShortDayLabel,
  formatShortTimestamp,
  resolveRangeStartMs,
  type ActiveFleetNode,
} from './model';
import { resolvePulsePreferences, type PulseRange } from './preferences';
import { TraceInspector } from './trace-inspector';
import { usePulseTurnSampler } from './use-pulse-sampler';

const RANGE_ORDER: readonly PulseRange[] = ['24h', '7d', '30d', 'all'];

const styles = stylex.create({
  scrollHost: {
    height: '100%',
    width: '100%',
    backgroundColor: colors.background,
  },
  container: {
    boxSizing: 'border-box',
    maxWidth: '1080px',
    width: '100%',
    marginInline: 'auto',
    paddingInline: space[6],
    paddingTop: space[6],
    paddingBottom: space[8],
    display: 'flex',
    flexDirection: 'column',
    gap: space[6],
  },
  pageHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: space[3],
  },
  headingBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    minWidth: 0,
  },
  pageTitle: {
    margin: 0,
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    fontWeight: 600,
    color: colors.label,
    letterSpacing: text.controlTracking,
  },
  pageSubtitle: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  headerControls: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
  },
  viewBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
  },
  kpiGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
    gap: space[3],
  },
  kpiLabel: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  kpiValueRow: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[1],
    fontVariantNumeric: 'tabular-nums',
  },
  kpiValue: {
    fontSize: 'clamp(1.6rem, 3.2vw, 2.25rem)',
    lineHeight: 1.05,
    fontWeight: 500,
    letterSpacing: '-0.025em',
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
  },
  kpiUnit: {
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 400,
    color: colors.secondaryLabel,
  },
  kpiSub: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  twoColGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
    gap: space[3],
    alignItems: 'stretch',
  },
  threeColGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
    gap: space[3],
    alignItems: 'stretch',
  },
  cardTopRow: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[2],
    flexWrap: 'wrap',
  },
  cardMetaCaption: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  cadenceGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
    gap: space[1.5],
  },
  dayCell: {
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between',
    gap: space[1],
    minHeight: '44px',
    padding: space[2],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    fontVariantNumeric: 'tabular-nums',
  },
  dayIntensity1: {
    backgroundColor: colors.gray5,
  },
  dayIntensity2: {
    backgroundColor: colors.gray4,
  },
  dayIntensity3: {
    backgroundColor: colors.label,
    color: colors.background,
  },
  dayLabel: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  dayLabelInverted: {
    color: colors.background,
    opacity: 0.78,
  },
  dayHours: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.label,
  },
  dayHoursInverted: {
    color: colors.background,
  },
  legendRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  legendSwatches: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  swatchSquare: {
    width: '10px',
    height: '10px',
    borderRadius: '3px',
    display: 'inline-block',
  },
  splitBar: {
    display: 'flex',
    width: '100%',
    height: '10px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.trayBackground,
    overflow: 'hidden',
    gap: '1px',
  },
  splitSegTools: {
    height: '100%',
    backgroundColor: colors.gray,
  },
  splitSegModel: {
    height: '100%',
    backgroundColor: colors.label,
  },
  splitSegWait: {
    height: '100%',
    backgroundColor: colors.warning,
  },
  splitList: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  splitRow: {
    display: 'grid',
    gridTemplateColumns: 'auto 1fr auto',
    alignItems: 'baseline',
    gap: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
  },
  dotSwatch: {
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    alignSelf: 'center',
  },
  rowPrimary: {
    color: colors.label,
    fontWeight: 500,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  rowSecondary: {
    color: colors.secondaryLabel,
    marginInlineStart: space[1.5],
    fontWeight: 400,
  },
  rowValue: {
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  waitingCallout: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    padding: space[2],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  waitingHeading: {
    color: colors.label,
    fontWeight: 500,
  },
  barTable: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  barRow: {
    display: 'grid',
    gridTemplateColumns: 'minmax(100px, 32%) 1fr auto',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
  },
  barTrack: {
    height: '8px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.wellBackground,
    overflow: 'hidden',
  },
  barFillPrimary: {
    height: '100%',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.label,
  },
  barFillMuted: {
    height: '100%',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.gray2,
  },
  handoffList: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  handoffRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    minWidth: 0,
  },
  handoffPair: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    color: colors.label,
    fontWeight: 500,
  },
  handoffName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  handoffTrailing: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
  sectionHeading: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
  },
  diagList: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  diagRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    minWidth: 0,
    fontVariantNumeric: 'tabular-nums',
  },
  diagHint: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  fleetStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  fleetRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingBlock: space[2],
  },
  fleetChildIndent: {
    paddingInlineStart: space[4],
  },
  fleetIdentity: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
    flex: '1 1 220px',
  },
  fleetTitleLine: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  fleetTitle: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  fleetMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  fleetActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
  },
  tracePickerBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  methodology: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingTop: space[2],
  },
  methodologyText: {
    margin: 0,
    maxWidth: '780px',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  methodologyLead: {
    color: colors.secondaryLabel,
    fontWeight: 500,
  },
  emptyText: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  inlineCenter: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
  },
});

function FleetNodeRows({
  node,
  depth,
  copy,
  onOpen,
  onInspectTrace,
  onStop,
}: {
  node: ActiveFleetNode;
  depth: number;
  copy: PulseCopy;
  onOpen: (s: SessionSummary) => void;
  onInspectTrace: (s: SessionSummary) => void;
  onStop: (s: SessionSummary) => void;
}) {
  const { session } = node;
  return (
    <>
      <div {...stylex.props(styles.fleetRow, depth > 0 && styles.fleetChildIndent)}>
        <div {...stylex.props(styles.fleetIdentity)}>
          <div {...stylex.props(styles.fleetTitleLine)}>
            {session.status === 'waiting' ? (
              <Badge tone="warning">
                {copy.activeFleet
                  .waitingBadge(
                    node.waitingDurationMs !== undefined
                      ? formatDurationCompact(node.waitingDurationMs)
                      : ''
                  )
                  .trim()}
              </Badge>
            ) : (
              <Badge tone="running">{copy.activeFleet.runningBadge}</Badge>
            )}
            <span {...stylex.props(styles.fleetTitle)}>
              {session.title || session.session.sessionId.slice(0, 8)}
            </span>
            {session.machinePresence === 'offline' ? (
              <Badge tone="danger">{copy.activeFleet.offlineBadge}</Badge>
            ) : null}
          </div>
          <div {...stylex.props(styles.fleetMeta)}>
            <span>{node.machineName}</span>
            <span>· {node.modelLabel}</span>
            {node.roleName ? <span>· {node.roleName}</span> : null}
            {node.contextPct !== undefined ? <span>· ctx {node.contextPct}%</span> : null}
          </div>
        </div>
        <div {...stylex.props(styles.fleetActions)}>
          <Button size="mini" variant="secondary" onClick={() => onInspectTrace(session)}>
            {copy.activeFleet.inspectTrace}
          </Button>
          <Button size="mini" variant="secondary" onClick={() => onOpen(session)}>
            {copy.activeFleet.openSession}
          </Button>
          <Button size="mini" variant="ghost" tone="destructive" onClick={() => onStop(session)}>
            {copy.activeFleet.stopSession}
          </Button>
        </div>
      </div>
      {node.children.map((child) => (
        <FleetNodeRows
          key={child.session.session.sessionId}
          node={child}
          depth={depth + 1}
          copy={copy}
          onOpen={onOpen}
          onInspectTrace={onInspectTrace}
          onStop={onStop}
        />
      ))}
    </>
  );
}

export function PulseScreen({ workspace, activeSession, params }: ScreenProps) {
  const { i18n } = useTranslation();
  const lody = useLody();
  const { values } = usePluginConfig();
  const prefs = resolvePulsePreferences(values);
  const sampleLimit = Number(values.sampleLimit) || 50;
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const copy = useMemo(
    () => getPulseCopy(i18n.resolvedLanguage ?? i18n.language),
    [i18n.language, i18n.resolvedLanguage]
  );

  const initialTab =
    params.tab === 'active' || params.tab === 'trace' || params.tab === 'recap'
      ? params.tab
      : params.session
        ? 'trace'
        : 'recap';
  const [activeTab, setActiveTab] = useState<'recap' | 'active' | 'trace'>(initialTab);
  const [range, setRange] = useState<PulseRange>(() => {
    const p = params.range;
    return p === '24h' || p === '7d' || p === '30d' || p === 'all' ? p : prefs.defaultRange;
  });
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    params.session ?? activeSession?.sessionId ?? null
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (params.session) {
      setSelectedSessionId(params.session);
      setActiveTab('trace');
    } else if (params.tab === 'active' || params.tab === 'trace' || params.tab === 'recap') {
      setActiveTab(params.tab);
    }
  }, [params.session, params.tab]);

  const activeSessionsQuery = useLodyQuery(workspace, lodyQueries.sessions, {
    archived: false,
    limit: 200,
  });
  const archivedSessionsQuery = useLodyQuery(workspace, lodyQueries.sessions, {
    archived: true,
    limit: 200,
  });
  const machinesQuery = useLodyQuery(workspace, lodyQueries.machines);
  const projectsQuery = useLodyQuery(workspace, lodyQueries.projects, { limit: 100 });
  const rolesQuery = useLodyQuery(workspace, lodyQueries.agentRoles);
  const schedulesQuery = useLodyQuery(workspace, lodyQueries.schedules);

  const allSessions = useMemo(() => {
    const active = activeSessionsQuery.status === 'ready' ? activeSessionsQuery.data.items : [];
    const archived =
      archivedSessionsQuery.status === 'ready' ? archivedSessionsQuery.data.items : [];
    const seen = new Set<string>();
    const combined: SessionSummary[] = [];
    for (const item of [...active, ...archived]) {
      if (seen.has(item.session.sessionId)) continue;
      seen.add(item.session.sessionId);
      combined.push(item);
    }
    return combined;
  }, [activeSessionsQuery, archivedSessionsQuery]);

  const hasLiveWork = useMemo(
    () => allSessions.some((s) => !s.archived && (s.status === 'busy' || s.status === 'waiting')),
    [allSessions]
  );

  useEffect(() => {
    setNowMs(Date.now());
    if (!hasLiveWork) return;
    const timer = setInterval(() => setNowMs(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [hasLiveWork, range]);

  // Frozen at mount / range change: resolving against the ticking clock would
  // rebuild the candidate list every 5s and churn the sampler for sessions that
  // merely drifted across a moving boundary.
  const rangeStartMs = useMemo(() => resolveRangeStartMs(range, Date.now()), [range]);
  const candidateRangeSessions = useMemo(() => {
    return allSessions.filter(
      (s) =>
        s.updatedAt >= rangeStartMs ||
        s.createdAt >= rangeStartMs ||
        s.status === 'busy' ||
        s.status === 'waiting'
    );
  }, [allSessions, rangeStartMs]);

  const sampler = usePulseTurnSampler({
    workspaceId: workspace.workspaceId,
    lody,
    candidateSessions: candidateRangeSessions,
    initialLimit: sampleLimit,
    enabled: true,
  });

  const model = useMemo(
    () =>
      buildWorkspacePulse({
        sessions: allSessions,
        sampledTurnsBySessionId: sampler.sampledTurnsBySessionId,
        machines: machinesQuery.status === 'ready' ? machinesQuery.data.items : [],
        projects: projectsQuery.status === 'ready' ? projectsQuery.data.items : [],
        roles: rolesQuery.status === 'ready' ? rolesQuery.data.items : [],
        schedules: schedulesQuery.status === 'ready' ? schedulesQuery.data.items : [],
        range,
        nowMs,
        labels: copy.modelLabels,
      }),
    [
      allSessions,
      copy.modelLabels,
      machinesQuery,
      nowMs,
      projectsQuery,
      range,
      rolesQuery,
      sampler.sampledTurnsBySessionId,
      schedulesQuery,
    ]
  );

  useEffect(() => {
    if (!selectedSessionId && allSessions.length > 0) {
      setSelectedSessionId(allSessions[0]!.session.sessionId);
    }
  }, [allSessions, selectedSessionId]);

  const missingSelectedSessionId = useMemo(
    () =>
      selectedSessionId && !allSessions.some((s) => s.session.sessionId === selectedSessionId)
        ? selectedSessionId
        : null,
    [allSessions, selectedSessionId]
  );

  const targetedTraceSessionsQuery = useLodyQuery(
    workspace,
    lodyQueries.sessions,
    missingSelectedSessionId
      ? { rootSessionId: missingSelectedSessionId, limit: 50 }
      : { sessionIds: [], limit: 1 }
  );

  const traceSessions = useMemo(() => {
    if (
      !missingSelectedSessionId ||
      targetedTraceSessionsQuery.status !== 'ready' ||
      targetedTraceSessionsQuery.data.items.length === 0
    ) {
      return allSessions;
    }
    const seen = new Set<string>();
    const merged: SessionSummary[] = [];
    for (const item of [...allSessions, ...targetedTraceSessionsQuery.data.items]) {
      if (seen.has(item.session.sessionId)) continue;
      seen.add(item.session.sessionId);
      merged.push(item);
    }
    return merged;
  }, [allSessions, missingSelectedSessionId, targetedTraceSessionsQuery]);

  const selectedTraceSummary = useMemo(() => {
    if (!selectedSessionId) return allSessions[0];
    const exact = traceSessions.find((s) => s.session.sessionId === selectedSessionId);
    if (exact) return exact;
    if (missingSelectedSessionId && targetedTraceSessionsQuery.status === 'loading') {
      return undefined;
    }
    return allSessions[0];
  }, [
    allSessions,
    missingSelectedSessionId,
    selectedSessionId,
    targetedTraceSessionsQuery.status,
    traceSessions,
  ]);

  const sessionPickerItems = useMemo(() => {
    const base = allSessions.slice(0, 60);
    const list =
      selectedTraceSummary &&
      !base.some((s) => s.session.sessionId === selectedTraceSummary.session.sessionId)
        ? [selectedTraceSummary, ...base]
        : base;
    return list.map((s) => ({
      value: s.session.sessionId,
      label: s.title || s.session.sessionId.slice(0, 8),
    }));
  }, [allSessions, selectedTraceSummary]);

  const hoursFigure = formatHoursHeadline(model.headline.agentHoursMs);
  const liveFleetCount = allSessions.filter(
    (s) => !s.archived && (s.status === 'busy' || s.status === 'waiting')
  ).length;

  const inspectSessionTrace = (s: SessionSummary) => {
    setSelectedSessionId(s.session.sessionId);
    setActiveTab('trace');
  };

  return (
    <ScrollArea {...stylex.props(styles.scrollHost)}>
      <div {...stylex.props(styles.container)} data-testid="pulse-screen">
        <header {...stylex.props(styles.pageHeader)}>
          <div {...stylex.props(styles.headingBlock)}>
            <h1 {...stylex.props(styles.pageTitle)}>{copy.title}</h1>
            <p {...stylex.props(styles.pageSubtitle)}>
              {copy.rangeLong[range]} · {copy.subtitle}
            </p>
          </div>
          <div {...stylex.props(styles.headerControls)}>
            <Tabs.Root
              value={range}
              onValueChange={(next) => {
                if (next === '24h' || next === '7d' || next === '30d' || next === 'all') {
                  setRange(next);
                }
              }}
            >
              <Tabs.List size="small">
                {RANGE_ORDER.map((r) => (
                  <Tabs.Tab key={r} value={r}>
                    {copy.ranges[r]}
                  </Tabs.Tab>
                ))}
              </Tabs.List>
            </Tabs.Root>
          </div>
        </header>

        <Tabs.Root
          value={activeTab}
          onValueChange={(next) => {
            if (next === 'recap' || next === 'active' || next === 'trace') {
              setActiveTab(next);
            }
          }}
        >
          <Tabs.List size="medium">
            <Tabs.Tab value="recap">{copy.tabs.recap}</Tabs.Tab>
            <Tabs.Tab value="active">
              <span {...stylex.props(styles.inlineCenter)}>
                {copy.tabs.active}
                {liveFleetCount > 0 ? (
                  <Badge tone={model.waitingOnYou.liveWaitingCount > 0 ? 'warning' : 'running'}>
                    {liveFleetCount}
                  </Badge>
                ) : null}
              </span>
            </Tabs.Tab>
            <Tabs.Tab value="trace">{copy.tabs.trace}</Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="recap">
            <div {...stylex.props(styles.viewBody)}>
              <div {...stylex.props(styles.kpiGrid)}>
                <Card.Root>
                  <p {...stylex.props(styles.kpiLabel)}>{copy.headline.agentHours}</p>
                  <div {...stylex.props(styles.kpiValueRow)}>
                    <span {...stylex.props(styles.kpiValue)}>{hoursFigure.value}</span>
                    <span {...stylex.props(styles.kpiUnit)}>{hoursFigure.unit}</span>
                  </div>
                  <p {...stylex.props(styles.kpiSub)}>
                    {copy.headline.agentHoursSub(
                      model.headline.totalTurns,
                      model.headline.totalSessionsInRange
                    )}
                  </p>
                </Card.Root>

                <Card.Root>
                  <p {...stylex.props(styles.kpiLabel)}>{copy.headline.conversations}</p>
                  <div {...stylex.props(styles.kpiValueRow)}>
                    <span {...stylex.props(styles.kpiValue)}>
                      {model.headline.conversations.total}
                    </span>
                  </div>
                  <p {...stylex.props(styles.kpiSub)}>
                    {copy.headline.conversationsSub(
                      model.headline.conversations.fromYou,
                      model.headline.conversations.delegated
                    )}
                  </p>
                </Card.Root>

                <Card.Root>
                  <p {...stylex.props(styles.kpiLabel)}>{copy.headline.mostAtOnce}</p>
                  <div {...stylex.props(styles.kpiValueRow)}>
                    <span {...stylex.props(styles.kpiValue)}>
                      {model.headline.peakConcurrency.count}
                    </span>
                  </div>
                  <p {...stylex.props(styles.kpiSub)}>
                    {copy.headline.mostAtOnceSub(
                      model.headline.peakConcurrency.atMs
                        ? formatShortTimestamp(model.headline.peakConcurrency.atMs, locale)
                        : null
                    )}
                  </p>
                </Card.Root>

                <Card.Root>
                  <p {...stylex.props(styles.kpiLabel)}>{copy.headline.delivery}</p>
                  <div {...stylex.props(styles.kpiValueRow)}>
                    <span {...stylex.props(styles.kpiValue)}>
                      {model.headline.delivery.mergedPrs}
                    </span>
                  </div>
                  <p {...stylex.props(styles.kpiSub)}>
                    {copy.headline.deliverySub(
                      model.headline.delivery.openPrs,
                      model.headline.delivery.unpublishedSessions
                    )}
                  </p>
                </Card.Root>
              </div>

              <div {...stylex.props(styles.twoColGrid)}>
                <Card.Root>
                  <div {...stylex.props(styles.cardTopRow)}>
                    <Card.Title as="h2">{copy.cadence.title}</Card.Title>
                    {model.cadence.busiestDay ? (
                      <span {...stylex.props(styles.cardMetaCaption)}>
                        {copy.cadence.busiest(
                          formatShortDayLabel(model.cadence.busiestDay.dayStartMs, locale),
                          formatDurationCompact(model.cadence.busiestDay.agentMs)
                        )}
                      </span>
                    ) : null}
                  </div>
                  <Card.Description>
                    {model.cadence.activeDays > 0
                      ? copy.cadence.subtitle(
                          model.cadence.activeDays,
                          model.cadence.totalDays,
                          formatDurationCompact(model.cadence.typicalActiveDayMs)
                        )
                      : copy.cadence.quiet}
                  </Card.Description>

                  <div {...stylex.props(styles.cadenceGrid)}>
                    {model.cadence.buckets.map((bucket) => (
                      <div
                        key={bucket.dayStartMs}
                        {...stylex.props(
                          styles.dayCell,
                          bucket.intensity === 1 && styles.dayIntensity1,
                          bucket.intensity === 2 && styles.dayIntensity2,
                          bucket.intensity === 3 && styles.dayIntensity3
                        )}
                      >
                        <span
                          {...stylex.props(
                            styles.dayLabel,
                            bucket.intensity === 3 && styles.dayLabelInverted
                          )}
                        >
                          {formatShortDayLabel(bucket.dayStartMs, locale)}
                        </span>
                        <span
                          {...stylex.props(
                            styles.dayHours,
                            bucket.intensity === 3 && styles.dayHoursInverted
                          )}
                        >
                          {bucket.agentMs > 0
                            ? formatDurationCompact(bucket.agentMs)
                            : bucket.sessionCount > 0
                              ? `${bucket.sessionCount}s`
                              : '—'}
                        </span>
                      </div>
                    ))}
                  </div>

                  <div {...stylex.props(styles.legendRow)}>
                    <div {...stylex.props(styles.legendSwatches)}>
                      <span
                        {...stylex.props(styles.swatchSquare)}
                        style={{ backgroundColor: colors.gray5 }}
                      />
                      <span>{copy.cadence.legendLow}</span>
                      <span
                        {...stylex.props(styles.swatchSquare)}
                        style={{ backgroundColor: colors.gray4 }}
                      />
                      <span>{copy.cadence.legendMid}</span>
                      <span
                        {...stylex.props(styles.swatchSquare)}
                        style={{ backgroundColor: colors.label }}
                      />
                      <span>{copy.cadence.legendHigh}</span>
                    </div>
                  </div>
                </Card.Root>

                <Card.Root>
                  <div {...stylex.props(styles.cardTopRow)}>
                    <Card.Title as="h2">{copy.timeSplit.title}</Card.Title>
                    <span {...stylex.props(styles.cardMetaCaption)}>
                      {formatDurationCompact(model.headline.agentHoursMs)}
                    </span>
                  </div>

                  <div {...stylex.props(styles.splitBar)}>
                    {model.timeSplit.toolsPct > 0 ? (
                      <div
                        {...stylex.props(styles.splitSegTools)}
                        style={{ width: `${model.timeSplit.toolsPct}%` }}
                      />
                    ) : null}
                    {model.timeSplit.modelPct > 0 ? (
                      <div
                        {...stylex.props(styles.splitSegModel)}
                        style={{ width: `${model.timeSplit.modelPct}%` }}
                      />
                    ) : null}
                    {model.timeSplit.waitingPct > 0 ? (
                      <div
                        {...stylex.props(styles.splitSegWait)}
                        style={{ width: `${model.timeSplit.waitingPct}%` }}
                      />
                    ) : null}
                  </div>

                  <div {...stylex.props(styles.splitList)}>
                    <div {...stylex.props(styles.splitRow)}>
                      <span
                        {...stylex.props(styles.dotSwatch)}
                        style={{ backgroundColor: colors.gray }}
                      />
                      <span {...stylex.props(styles.rowPrimary)}>
                        {copy.timeSplit.tools}
                        <span {...stylex.props(styles.rowSecondary)}>
                          {copy.timeSplit.toolsDesc}
                        </span>
                      </span>
                      <span {...stylex.props(styles.rowValue)}>
                        {model.timeSplit.toolsPct}% ·{' '}
                        {formatDurationCompact(model.timeSplit.toolsMs)}
                      </span>
                    </div>

                    <div {...stylex.props(styles.splitRow)}>
                      <span
                        {...stylex.props(styles.dotSwatch)}
                        style={{ backgroundColor: colors.label }}
                      />
                      <span {...stylex.props(styles.rowPrimary)}>
                        {copy.timeSplit.model}
                        <span {...stylex.props(styles.rowSecondary)}>
                          {copy.timeSplit.modelDesc}
                        </span>
                      </span>
                      <span {...stylex.props(styles.rowValue)}>
                        {model.timeSplit.modelPct}% ·{' '}
                        {formatDurationCompact(model.timeSplit.modelMs)}
                      </span>
                    </div>

                    <div {...stylex.props(styles.splitRow)}>
                      <span
                        {...stylex.props(styles.dotSwatch)}
                        style={{ backgroundColor: colors.warning }}
                      />
                      <span {...stylex.props(styles.rowPrimary)}>
                        {copy.timeSplit.waiting}
                        <span {...stylex.props(styles.rowSecondary)}>
                          {copy.timeSplit.waitingDesc}
                        </span>
                      </span>
                      <span {...stylex.props(styles.rowValue)}>
                        {model.timeSplit.waitingPct}% ·{' '}
                        {formatDurationCompact(model.timeSplit.waitingMs)}
                      </span>
                    </div>
                  </div>

                  <div {...stylex.props(styles.waitingCallout)}>
                    <span {...stylex.props(styles.waitingHeading)}>
                      {copy.timeSplit.waitingTitle}
                    </span>
                    <span>
                      {model.waitingOnYou.askCount > 0
                        ? copy.timeSplit.waitingStats(
                            model.waitingOnYou.askCount,
                            formatDurationCompact(model.waitingOnYou.typicalWaitMs),
                            formatDurationCompact(model.waitingOnYou.longestWaitMs)
                          )
                        : copy.timeSplit.noWaits}
                    </span>
                  </div>
                </Card.Root>
              </div>

              <div {...stylex.props(styles.twoColGrid)}>
                <Card.Root>
                  <Card.Header>
                    <Card.Title as="h2">{copy.models.title}</Card.Title>
                    <Card.Description>
                      {copy.models.subtitle(model.models.totalModels)}
                    </Card.Description>
                  </Card.Header>

                  {model.models.rows.length === 0 ? (
                    <p {...stylex.props(styles.emptyText)}>{copy.models.empty}</p>
                  ) : (
                    <div {...stylex.props(styles.barTable)}>
                      {model.models.rows.map((row) => (
                        <div key={row.key} {...stylex.props(styles.barRow)}>
                          <span {...stylex.props(styles.rowPrimary)}>
                            {row.isRemainder
                              ? copy.models.otherModels(Number(row.label.slice(1)))
                              : row.label}
                          </span>
                          <div {...stylex.props(styles.barTrack)}>
                            <div
                              {...stylex.props(
                                row.isRemainder ? styles.barFillMuted : styles.barFillPrimary
                              )}
                              style={{ width: `${Math.max(3, row.sharePct)}%` }}
                            />
                          </div>
                          <span {...stylex.props(styles.rowValue)}>
                            {row.runtimeMs > 0 ? `${formatDurationCompact(row.runtimeMs)} · ` : ''}
                            {copy.models.runsLabel(row.turns, row.sessions)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </Card.Root>

                <Card.Root>
                  <Card.Header>
                    <Card.Title as="h2">{copy.handoffs.title}</Card.Title>
                    <Card.Description>
                      {copy.handoffs.subtitle(
                        model.handoffs.totalHandoffs,
                        model.handoffs.remoteHandoffs
                      )}
                    </Card.Description>
                  </Card.Header>

                  {model.handoffs.rows.length === 0 ? (
                    <p {...stylex.props(styles.emptyText)}>{copy.handoffs.empty}</p>
                  ) : (
                    <div {...stylex.props(styles.handoffList)}>
                      {model.handoffs.rows.map((row) => (
                        <div key={row.key} {...stylex.props(styles.handoffRow)}>
                          <div {...stylex.props(styles.handoffPair)}>
                            <span {...stylex.props(styles.handoffName)}>{row.fromLabel}</span>
                            <ArrowRight style={{ width: 12, height: 12, flexShrink: 0 }} />
                            <span {...stylex.props(styles.handoffName)}>{row.toLabel}</span>
                          </div>
                          <div {...stylex.props(styles.handoffTrailing)}>
                            {row.remoteCount > 0 ? (
                              <Badge tone="running">
                                {copy.handoffs.remoteBadge(row.remoteCount)}
                              </Badge>
                            ) : null}
                            {row.failedCount > 0 ? (
                              <Badge tone="danger">
                                {copy.handoffs.failedBadge(row.failedCount)}
                              </Badge>
                            ) : null}
                            {row.unfinishedCount > 0 ? (
                              <Badge tone="warning">
                                {copy.handoffs.unfinishedBadge(row.unfinishedCount)}
                              </Badge>
                            ) : null}
                            <span>{row.count}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </Card.Root>
              </div>

              <h2 {...stylex.props(styles.sectionHeading)}>{copy.diagnostics.sectionTitle}</h2>
              <div {...stylex.props(styles.threeColGrid)}>
                <Card.Root>
                  <Card.Header>
                    <Card.Title as="h3">{copy.diagnostics.toolFrictionTitle}</Card.Title>
                    <Card.Description>
                      {copy.diagnostics.toolFrictionSummary(
                        model.diagnostics.toolFriction.totalCalls,
                        model.diagnostics.toolFriction.commandCalls,
                        model.diagnostics.toolFriction.failedCalls
                      )}
                    </Card.Description>
                  </Card.Header>

                  {model.diagnostics.toolFriction.topFailing.length === 0 ? (
                    <p {...stylex.props(styles.emptyText)}>{copy.diagnostics.noToolFailures}</p>
                  ) : (
                    <div {...stylex.props(styles.diagList)}>
                      {model.diagnostics.toolFriction.topFailing.map((item) => (
                        <div key={item.key} {...stylex.props(styles.diagRow)}>
                          <span {...stylex.props(styles.rowPrimary)}>{item.label}</span>
                          <Badge tone="danger">
                            {item.failed} / {item.total}
                          </Badge>
                        </div>
                      ))}
                    </div>
                  )}
                  <p {...stylex.props(styles.diagHint)}>{copy.diagnostics.toolFrictionHint}</p>
                </Card.Root>

                <Card.Root>
                  <Card.Header>
                    <Card.Title as="h3">{copy.diagnostics.contextTitle}</Card.Title>
                    <Card.Description>
                      {copy.diagnostics.contextSummary(
                        model.diagnostics.contextHealth.compactions,
                        model.diagnostics.contextHealth.highPressureSessions.length
                      )}
                    </Card.Description>
                  </Card.Header>

                  {model.diagnostics.contextHealth.highPressureSessions.length === 0 ? (
                    <p {...stylex.props(styles.emptyText)}>{copy.diagnostics.noContextPressure}</p>
                  ) : (
                    <div {...stylex.props(styles.diagList)}>
                      {model.diagnostics.contextHealth.highPressureSessions.map(
                        ({ session, pct }) => (
                          <div key={session.session.sessionId} {...stylex.props(styles.diagRow)}>
                            <span {...stylex.props(styles.rowPrimary)}>
                              {session.title || session.session.sessionId.slice(0, 8)}
                            </span>
                            <span {...stylex.props(styles.inlineCenter)}>
                              <Badge tone={pct >= 92 ? 'danger' : 'warning'}>{pct}%</Badge>
                              <Button
                                size="mini"
                                variant="ghost"
                                onClick={() => lody.sessions.open(session.session)}
                              >
                                {copy.activeFleet.openSession}
                              </Button>
                            </span>
                          </div>
                        )
                      )}
                    </div>
                  )}
                  <p {...stylex.props(styles.diagHint)}>{copy.diagnostics.contextHint}</p>
                </Card.Root>

                <Card.Root>
                  <Card.Header>
                    <Card.Title as="h3">{copy.diagnostics.hygieneTitle}</Card.Title>
                    <Card.Description>
                      {copy.diagnostics.hygieneSummary(
                        model.diagnostics.outcomes.completedTurns,
                        model.diagnostics.outcomes.failedTurns,
                        model.diagnostics.outcomes.cancelledTurns
                      )}
                    </Card.Description>
                  </Card.Header>

                  {model.diagnostics.outcomes.unpublishedSessions.length === 0 &&
                  model.diagnostics.outcomes.settledUnarchivedWorktrees.length === 0 &&
                  model.diagnostics.outcomes.failedLatestSessions.length === 0 ? (
                    <p {...stylex.props(styles.emptyText)}>{copy.diagnostics.cleanHygiene}</p>
                  ) : (
                    <div {...stylex.props(styles.diagList)}>
                      {model.diagnostics.outcomes.unpublishedSessions.length > 0 ? (
                        <p {...stylex.props(styles.emptyText)}>
                          {copy.diagnostics.unpublishedLabel(
                            model.headline.delivery.unpublishedSessions
                          )}
                        </p>
                      ) : null}
                      {model.diagnostics.outcomes.settledUnarchivedWorktrees.length > 0 ? (
                        <>
                          <p {...stylex.props(styles.emptyText)}>
                            {copy.diagnostics.settledWorktreesLabel(
                              model.diagnostics.outcomes.settledUnarchivedWorktrees.length
                            )}
                          </p>
                          {model.diagnostics.outcomes.settledUnarchivedWorktrees
                            .slice(0, 3)
                            .map((s) => (
                              <div key={s.session.sessionId} {...stylex.props(styles.diagRow)}>
                                <span {...stylex.props(styles.rowPrimary)}>
                                  {s.title || s.branchName || s.session.sessionId.slice(0, 8)}
                                </span>
                                <Button
                                  size="mini"
                                  variant="secondary"
                                  onClick={() =>
                                    void lody.sessions
                                      .requestArchive(s.session)
                                      .catch((err) =>
                                        lody.ui.toast(
                                          err instanceof Error ? err.message : String(err)
                                        )
                                      )
                                  }
                                >
                                  {copy.diagnostics.archiveWorktree}
                                </Button>
                              </div>
                            ))}
                        </>
                      ) : null}
                    </div>
                  )}
                </Card.Root>
              </div>

              <div {...stylex.props(styles.methodology)}>
                <p {...stylex.props(styles.methodologyText)}>
                  <span {...stylex.props(styles.methodologyLead)}>{copy.methodology.title}: </span>
                  {copy.methodology.body(
                    model.headline.sampledSessionCount,
                    model.headline.totalSessionsInRange,
                    sampler.isSampling
                  )}
                </p>
                {sampler.isSampling ? (
                  <Spinner size="small" />
                ) : sampler.capReached ? (
                  <Button size="mini" variant="secondary" onClick={sampler.expandAll}>
                    {copy.methodology.inspectAll(sampler.remainingCount)}
                  </Button>
                ) : null}
              </div>
            </div>
          </Tabs.Panel>

          <Tabs.Panel value="active">
            <div {...stylex.props(styles.viewBody)}>
              <Card.Root>
                {model.activeFleet.length === 0 ? (
                  <Card.Header>
                    <Card.Title as="h3">{copy.activeFleet.emptyTitle}</Card.Title>
                    <Card.Description>{copy.activeFleet.emptyDesc}</Card.Description>
                  </Card.Header>
                ) : (
                  <div {...stylex.props(styles.fleetStack)}>
                    {model.activeFleet.map((node, index) => (
                      <div key={node.session.session.sessionId}>
                        {index > 0 ? <Separator /> : null}
                        <FleetNodeRows
                          node={node}
                          depth={0}
                          copy={copy}
                          onOpen={(s) => lody.sessions.open(s.session)}
                          onInspectTrace={inspectSessionTrace}
                          onStop={(s) =>
                            void lody.sessions
                              .requestStop(s.session)
                              .catch((err) =>
                                lody.ui.toast(err instanceof Error ? err.message : String(err))
                              )
                          }
                        />
                      </div>
                    ))}
                  </div>
                )}
              </Card.Root>
            </div>
          </Tabs.Panel>

          <Tabs.Panel value="trace">
            <div {...stylex.props(styles.viewBody)}>
              {sessionPickerItems.length > 0 ? (
                <div {...stylex.props(styles.tracePickerBar)}>
                  <Select.Root
                    items={sessionPickerItems}
                    value={selectedTraceSummary?.session.sessionId ?? ''}
                    onValueChange={(next) => {
                      if (next) setSelectedSessionId(next);
                    }}
                  >
                    <Select.Trigger aria-label={copy.trace.pickSession}>
                      <Select.Value />
                    </Select.Trigger>
                    <Select.Content>
                      {sessionPickerItems.map((item) => (
                        <Select.Item key={item.value} value={item.value}>
                          {item.label}
                        </Select.Item>
                      ))}
                    </Select.Content>
                  </Select.Root>
                  {selectedTraceSummary ? (
                    <Button
                      size="small"
                      variant="secondary"
                      onClick={() => lody.sessions.open(selectedTraceSummary.session)}
                    >
                      {copy.activeFleet.openSession}
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {selectedTraceSummary ? (
                <TraceInspector
                  session={selectedTraceSummary.session}
                  summary={selectedTraceSummary}
                  allSessions={traceSessions}
                  copy={copy}
                  locale={locale}
                  nowMs={nowMs}
                  preloadedTurns={sampler.sampledTurnsBySessionId.get(
                    selectedTraceSummary.session.sessionId
                  )}
                />
              ) : (
                <Card.Root>
                  <p {...stylex.props(styles.emptyText)}>{copy.trace.noSessionSelected}</p>
                </Card.Root>
              )}
            </div>
          </Tabs.Panel>
        </Tabs.Root>
      </div>
    </ScrollArea>
  );
}
