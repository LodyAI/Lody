import { useEffect, useMemo, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  AlertCircle,
  ArrowRight,
  Clock,
  Copy,
  GitFork,
  RefreshCw,
  Terminal,
  Wrench,
} from 'lucide-react';
import {
  lodyCommands,
  lodyQueries,
  useLody,
  useLodyCommand,
  useLodyQuery,
  type SessionRef,
  type SessionSummary,
  type SessionTurnRecord,
} from '@lody/plugin-sdk/client';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { Separator } from '@lody/ui/separator';
import { Spinner } from '@lody/ui/spinner';
import { Tabs } from '@lody/ui/tabs';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { PulseCopy } from './copy';
import { buildSessionTrace, formatClockTime, formatDurationCompact, type TraceStep } from './model';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
  },
  headerRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  titleGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    minWidth: 0,
    flex: '1 1 200px',
  },
  sessionTitle: {
    margin: 0,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  metaLine: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  elapsedFigure: {
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    fontWeight: 500,
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
    flexShrink: 0,
  },
  splitTrack: {
    display: 'flex',
    width: '100%',
    height: '8px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.trayBackground,
    overflow: 'hidden',
    gap: '1px',
  },
  segTools: {
    height: '100%',
    backgroundColor: colors.gray,
  },
  segModel: {
    height: '100%',
    backgroundColor: colors.label,
  },
  segWaiting: {
    height: '100%',
    backgroundColor: colors.warning,
  },
  segIdle: {
    height: '100%',
    backgroundColor: colors.gray4,
  },
  legendGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
    gap: space[2],
  },
  legendItem: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  legendSwatch: {
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    flexShrink: 0,
  },
  legendLabel: {
    color: colors.label,
    fontWeight: 500,
  },
  timelineHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexWrap: 'wrap',
  },
  axisRow: {
    display: 'grid',
    gridTemplateColumns: 'minmax(130px, 34%) 1fr',
    gap: space[3],
    alignItems: 'center',
    paddingBottom: space[1],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  axisTrack: {
    position: 'relative',
    display: 'flex',
    justifyContent: 'space-between',
    minWidth: 0,
  },
  routineRow: {
    display: 'grid',
    gridTemplateColumns: 'minmax(130px, 34%) 1fr',
    gap: space[3],
    alignItems: 'center',
    paddingBlock: space[1.5],
    paddingInline: space[2],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
  },
  routineLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  densityStrip: {
    position: 'relative',
    display: 'flex',
    alignItems: 'flex-end',
    gap: '2px',
    height: '18px',
    minWidth: 0,
  },
  densityBar: {
    flex: '1 1 0%',
    minWidth: 0,
    borderRadius: '1px',
    backgroundColor: colors.gray3,
  },
  densityMarkerFail: {
    position: 'absolute',
    top: '-2px',
    width: '4px',
    height: '4px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.destructive,
    transform: 'translateX(-50%)',
  },
  densityMarkerCompact: {
    position: 'absolute',
    top: '-2px',
    width: '4px',
    height: '4px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.accent,
    transform: 'translateX(-50%)',
  },
  stepsList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
  },
  stepButton: {
    boxSizing: 'border-box',
    display: 'grid',
    gridTemplateColumns: 'minmax(130px, 34%) 1fr',
    gap: space[3],
    alignItems: 'center',
    width: '100%',
    margin: 0,
    paddingBlock: space[1.5],
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.small,
    cornerShape: corner.round,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: 'none',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
  },
  stepSelected: {
    backgroundColor: {
      default: colors.selectedFill,
      ':hover': colors.selectedFill,
    },
  },
  stepLead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[1.5],
    minWidth: 0,
  },
  stepNameWrap: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  stepGlyph: {
    width: '13px',
    height: '13px',
    flexShrink: 0,
    color: colors.secondaryLabel,
  },
  stepGlyphFailed: {
    color: colors.destructive,
  },
  stepGlyphWaiting: {
    color: colors.warning,
  },
  stepGlyphRunning: {
    color: colors.accent,
  },
  stepName: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  stepDuration: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    flexShrink: 0,
    fontVariantNumeric: 'tabular-nums',
  },
  swimlaneTrack: {
    position: 'relative',
    height: '14px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.wellBackground,
    minWidth: 0,
    overflow: 'hidden',
  },
  swimlaneBar: {
    position: 'absolute',
    top: '3px',
    height: '8px',
    minWidth: '4px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.secondaryLabel,
  },
  barCommand: {
    backgroundColor: colors.label,
  },
  barDelegation: {
    backgroundColor: colors.accent,
  },
  barRemote: {
    backgroundColor: colors.accent,
  },
  barWaiting: {
    backgroundColor: colors.warning,
  },
  barFailed: {
    backgroundColor: colors.destructive,
  },
  detailPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
  },
  detailHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  detailTitle: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  codeWell: {
    margin: 0,
    padding: space[2],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    overflowX: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  detailMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  detailActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
  },
  footnote: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  emptyState: {
    paddingBlock: space[6],
    textAlign: 'center',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  loadingRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    paddingBlock: space[6],
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  badgeGlyph: {
    width: '100%',
    height: '100%',
  },
});

function SubagentStepCount({
  session,
  runId,
  copy,
}: {
  session: SessionRef;
  runId: string;
  copy: PulseCopy;
}) {
  const detail = useLodyQuery(session, lodyQueries.subagentRun, { runId });
  if (detail.status !== 'ready' || !detail.data) return null;
  const stepCount = detail.data.turns.reduce((acc, t) => acc + t.toolCalls.length, 0);
  if (stepCount === 0) return null;
  return <span>{copy.trace.subagentSteps(stepCount)}</span>;
}

export function TraceInspector({
  session,
  summary,
  allSessions,
  copy,
  locale,
  nowMs,
  preloadedTurns,
  onOpenFullPulse,
}: {
  readonly session: SessionRef;
  readonly summary?: SessionSummary;
  readonly allSessions: readonly SessionSummary[];
  readonly copy: PulseCopy;
  readonly locale: string;
  readonly nowMs: number;
  readonly preloadedTurns?: readonly SessionTurnRecord[];
  readonly onOpenFullPulse?: () => void;
}) {
  const lody = useLody();
  const forkCmd = useLodyCommand(session, lodyCommands.sessionFork);
  const turnsQuery = useLodyQuery(session, lodyQueries.sessionTurns, { limit: 100 });
  const [filterMode, setFilterMode] = useState<'notable' | 'all'>('notable');
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);

  const turns: readonly SessionTurnRecord[] =
    preloadedTurns ?? (turnsQuery.status === 'ready' ? turnsQuery.data.items : []);

  const childSessions = useMemo(
    () =>
      allSessions.filter(
        (candidate) =>
          candidate.session.sessionId !== session.sessionId &&
          (candidate.openedBySessionId === session.sessionId ||
            candidate.openedByRootSessionId === session.sessionId)
      ),
    [allSessions, session.sessionId]
  );

  const trace = useMemo(
    () =>
      buildSessionTrace({
        session: summary,
        turns,
        childSessions,
        nowMs,
        labels: copy.modelLabels,
      }),
    [childSessions, copy.modelLabels, nowMs, summary, turns]
  );

  const visibleSteps = useMemo(() => {
    if (filterMode === 'all') return trace.steps;
    const notable = trace.steps.filter((s) => s.isNotable);
    return notable.length > 0 ? notable : trace.steps;
  }, [filterMode, trace.steps]);

  useEffect(() => {
    if (visibleSteps.length === 0) {
      setSelectedStepId(null);
      return;
    }
    if (!selectedStepId || !visibleSteps.some((s) => s.id === selectedStepId)) {
      setSelectedStepId(visibleSteps[visibleSteps.length - 1]!.id);
    }
  }, [selectedStepId, visibleSteps]);

  const selectedStep: TraceStep | undefined = useMemo(
    () =>
      visibleSteps.find((s) => s.id === selectedStepId) ?? visibleSteps[visibleSteps.length - 1],
    [selectedStepId, visibleSteps]
  );

  if (!preloadedTurns && turnsQuery.status === 'loading') {
    return (
      <div {...stylex.props(styles.loadingRow)}>
        <Spinner size="small" />
      </div>
    );
  }

  const statusTone =
    summary?.status === 'waiting'
      ? 'warning'
      : summary?.status === 'busy'
        ? 'running'
        : summary?.failedLatestTurn
          ? 'danger'
          : 'neutral';

  const statusText =
    summary?.status === 'waiting'
      ? copy.activeFleet
          .waitingBadge(
            summary.awaitingUserSince
              ? formatDurationCompact(Math.max(0, nowMs - summary.awaitingUserSince))
              : ''
          )
          .trim()
      : summary?.status === 'busy'
        ? copy.activeFleet.runningBadge
        : summary?.lastModel?.name ||
          summary?.lastModel?.modelId ||
          summary?.agentType ||
          copy.trace.idleBadge;

  return (
    <div {...stylex.props(styles.root)} data-testid="pulse-trace-inspector">
      <div {...stylex.props(styles.headerRow)}>
        <div {...stylex.props(styles.titleGroup)}>
          {summary?.title ? <h3 {...stylex.props(styles.sessionTitle)}>{summary.title}</h3> : null}
          <div {...stylex.props(styles.metaLine)}>
            <Badge tone={statusTone}>{statusText}</Badge>
            <span>
              {copy.trace.summaryLine(
                trace.counts.turns,
                trace.counts.steps,
                trace.counts.failedSteps
              )}
            </span>
          </div>
        </div>
        <div {...stylex.props(styles.metaLine)}>
          <span {...stylex.props(styles.elapsedFigure)}>
            {formatDurationCompact(trace.totalElapsedMs)}
          </span>
          {onOpenFullPulse ? (
            <Button size="small" variant="secondary" onClick={onOpenFullPulse}>
              {copy.openFullPulse}
            </Button>
          ) : null}
        </div>
      </div>

      <Card.Root>
        <Card.Header>
          <Card.Title as="h4">{copy.timeSplit.title}</Card.Title>
        </Card.Header>
        <div {...stylex.props(styles.splitTrack)} role="img" aria-label={copy.timeSplit.title}>
          {trace.breakdown.toolsPct > 0 ? (
            <div
              {...stylex.props(styles.segTools)}
              style={{ width: `${trace.breakdown.toolsPct}%` }}
            />
          ) : null}
          {trace.breakdown.modelPct > 0 ? (
            <div
              {...stylex.props(styles.segModel)}
              style={{ width: `${trace.breakdown.modelPct}%` }}
            />
          ) : null}
          {trace.breakdown.waitingPct > 0 ? (
            <div
              {...stylex.props(styles.segWaiting)}
              style={{ width: `${trace.breakdown.waitingPct}%` }}
            />
          ) : null}
          {trace.breakdown.idlePct > 0 ? (
            <div
              {...stylex.props(styles.segIdle)}
              style={{ width: `${trace.breakdown.idlePct}%` }}
            />
          ) : null}
        </div>
        <div {...stylex.props(styles.legendGrid)}>
          <div {...stylex.props(styles.legendItem)}>
            <span {...stylex.props(styles.legendSwatch)} style={{ backgroundColor: colors.gray }} />
            <span {...stylex.props(styles.legendLabel)}>{copy.timeSplit.tools}</span>
            <span>
              {trace.breakdown.toolsPct}% · {formatDurationCompact(trace.breakdown.toolsMs)}
            </span>
          </div>
          <div {...stylex.props(styles.legendItem)}>
            <span
              {...stylex.props(styles.legendSwatch)}
              style={{ backgroundColor: colors.label }}
            />
            <span {...stylex.props(styles.legendLabel)}>{copy.timeSplit.model}</span>
            <span>
              {trace.breakdown.modelPct}% · {formatDurationCompact(trace.breakdown.modelMs)}
            </span>
          </div>
          {trace.breakdown.waitingMs > 0 ? (
            <div {...stylex.props(styles.legendItem)}>
              <span
                {...stylex.props(styles.legendSwatch)}
                style={{ backgroundColor: colors.warning }}
              />
              <span {...stylex.props(styles.legendLabel)}>{copy.timeSplit.waiting}</span>
              <span>
                {trace.breakdown.waitingPct}% · {formatDurationCompact(trace.breakdown.waitingMs)}
              </span>
            </div>
          ) : null}
          {trace.breakdown.idleMs > 1_000 ? (
            <div {...stylex.props(styles.legendItem)}>
              <span
                {...stylex.props(styles.legendSwatch)}
                style={{ backgroundColor: colors.gray4 }}
              />
              <span {...stylex.props(styles.legendLabel)}>{copy.timeSplit.idle}</span>
              <span>
                {trace.breakdown.idlePct}% · {formatDurationCompact(trace.breakdown.idleMs)}
              </span>
            </div>
          ) : null}
        </div>
      </Card.Root>

      <Card.Root>
        <div {...stylex.props(styles.timelineHeader)}>
          <Tabs.Root
            value={filterMode}
            onValueChange={(value) => {
              if (value === 'notable' || value === 'all') setFilterMode(value);
            }}
          >
            <Tabs.List size="small">
              <Tabs.Tab value="notable">{copy.trace.filterNotable}</Tabs.Tab>
              <Tabs.Tab value="all">
                {copy.trace.filterAll} ({trace.counts.steps})
              </Tabs.Tab>
            </Tabs.List>
          </Tabs.Root>
        </div>

        {trace.steps.length === 0 ? (
          <div {...stylex.props(styles.emptyState)}>{copy.trace.emptySteps}</div>
        ) : (
          <>
            <div {...stylex.props(styles.axisRow)}>
              <span />
              <div {...stylex.props(styles.axisTrack)}>
                {trace.axisTicks.map((tick) => (
                  <span key={tick.pct}>{formatClockTime(tick.timeMs, locale)}</span>
                ))}
              </div>
            </div>

            {filterMode === 'notable' &&
            trace.routineSummary.count > 0 &&
            visibleSteps.length < trace.steps.length ? (
              <div {...stylex.props(styles.routineRow)}>
                <span {...stylex.props(styles.routineLabel)}>
                  {copy.trace.routineFolded(
                    trace.routineSummary.count,
                    formatDurationCompact(trace.routineSummary.totalMs)
                  )}
                </span>
                <div {...stylex.props(styles.densityStrip)}>
                  {trace.routineSummary.densityBins.map((ratio, idx) => (
                    <span
                      key={idx}
                      {...stylex.props(styles.densityBar)}
                      style={{
                        height: `${Math.max(15, Math.round(ratio * 100))}%`,
                        opacity: ratio > 0 ? 0.85 : 0.2,
                      }}
                    />
                  ))}
                  {trace.routineSummary.failureTicksPct.map((pct, idx) => (
                    <span
                      key={`f-${idx}`}
                      {...stylex.props(styles.densityMarkerFail)}
                      style={{ left: `${pct}%` }}
                    />
                  ))}
                  {trace.routineSummary.compactionTicksPct.map((pct, idx) => (
                    <span
                      key={`c-${idx}`}
                      {...stylex.props(styles.densityMarkerCompact)}
                      style={{ left: `${pct}%` }}
                    />
                  ))}
                </div>
              </div>
            ) : null}

            <div
              {...stylex.props(styles.stepsList)}
              role="listbox"
              aria-label={copy.trace.stepsListLabel}
            >
              {visibleSteps.map((step) => {
                const isSelected = selectedStep?.id === step.id;
                const Icon =
                  step.kind === 'command'
                    ? Terminal
                    : step.kind === 'delegation' || step.kind === 'subagent'
                      ? ArrowRight
                      : step.kind === 'waiting'
                        ? Clock
                        : step.kind === 'compaction' || step.kind === 'retry'
                          ? RefreshCw
                          : step.status === 'failed'
                            ? AlertCircle
                            : Wrench;
                return (
                  <button
                    key={step.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => setSelectedStepId(step.id)}
                    {...stylex.props(styles.stepButton, isSelected && styles.stepSelected)}
                  >
                    <div {...stylex.props(styles.stepLead)}>
                      <div {...stylex.props(styles.stepNameWrap)}>
                        <Icon
                          {...stylex.props(
                            styles.stepGlyph,
                            step.status === 'failed' && styles.stepGlyphFailed,
                            step.status === 'waiting' && styles.stepGlyphWaiting,
                            step.status === 'running' && styles.stepGlyphRunning
                          )}
                        />
                        <span {...stylex.props(styles.stepName)}>{step.label}</span>
                        {step.isRemote ? (
                          <Badge tone="running">{copy.trace.remoteTag}</Badge>
                        ) : null}
                      </div>
                      <span {...stylex.props(styles.stepDuration)}>
                        {step.hasExactTiming ? formatDurationCompact(step.durationMs) : '·'}
                      </span>
                    </div>
                    <div {...stylex.props(styles.swimlaneTrack)}>
                      <div
                        {...stylex.props(
                          styles.swimlaneBar,
                          step.kind === 'command' && styles.barCommand,
                          (step.kind === 'delegation' || step.kind === 'subagent') &&
                            styles.barDelegation,
                          step.isRemote && styles.barRemote,
                          step.status === 'waiting' && styles.barWaiting,
                          step.status === 'failed' && styles.barFailed
                        )}
                        style={{
                          left: `${step.leftPct}%`,
                          width: `${step.widthPct}%`,
                        }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>

            {selectedStep ? (
              <>
                <Separator />
                <div {...stylex.props(styles.detailPanel)} data-testid="pulse-trace-step-detail">
                  <div {...stylex.props(styles.detailHeader)}>
                    <span {...stylex.props(styles.detailTitle)}>{selectedStep.label}</span>
                    <Badge
                      tone={
                        selectedStep.status === 'failed'
                          ? 'danger'
                          : selectedStep.status === 'waiting'
                            ? 'warning'
                            : selectedStep.status === 'running'
                              ? 'running'
                              : 'neutral'
                      }
                    >
                      {selectedStep.status}
                    </Badge>
                  </div>

                  {selectedStep.command ? (
                    <pre {...stylex.props(styles.codeWell)}>{selectedStep.command}</pre>
                  ) : selectedStep.detail ? (
                    <div {...stylex.props(styles.detailMeta)}>{selectedStep.detail}</div>
                  ) : null}

                  <div {...stylex.props(styles.detailMeta)}>
                    <span>{formatClockTime(selectedStep.startedAt, locale)}</span>
                    {selectedStep.hasExactTiming ? (
                      <span>· {formatDurationCompact(selectedStep.durationMs)}</span>
                    ) : null}
                    {selectedStep.modelLabel ? <span>· {selectedStep.modelLabel}</span> : null}
                    {selectedStep.mcpServer ? <span>· MCP: {selectedStep.mcpServer}</span> : null}
                    {selectedStep.subagentRunId ? (
                      <SubagentStepCount
                        session={session}
                        runId={selectedStep.subagentRunId}
                        copy={copy}
                      />
                    ) : null}
                  </div>

                  {selectedStep.locations.length > 0 ? (
                    <div {...stylex.props(styles.detailMeta)}>
                      {selectedStep.locations.map((loc, i) => (
                        <span key={`${loc.path}:${i}`}>
                          {loc.path}
                          {loc.line ? `:${loc.line}` : ''}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <div {...stylex.props(styles.detailActions)}>
                    {selectedStep.command ? (
                      <Button
                        size="mini"
                        variant="secondary"
                        onClick={() => {
                          void lody.ui
                            .copyToClipboard(selectedStep.command!)
                            .then(() => lody.ui.toast(copy.trace.copied));
                        }}
                      >
                        <Copy
                          {...stylex.props(styles.badgeGlyph)}
                          style={{ width: 12, height: 12 }}
                        />
                        {copy.trace.copyCommand}
                      </Button>
                    ) : null}
                    {selectedStep.targetSession ? (
                      <Button
                        size="mini"
                        variant="secondary"
                        onClick={() => lody.sessions.open(selectedStep.targetSession!)}
                      >
                        {copy.trace.openChild}
                      </Button>
                    ) : null}
                    {selectedStep.turnId ? (
                      <Button
                        size="mini"
                        variant="secondary"
                        disabled={forkCmd.pending}
                        onClick={() => {
                          void forkCmd
                            .mutate({ fromTurnId: selectedStep.turnId })
                            .then((forked) => lody.sessions.open(forked))
                            .catch((err) =>
                              lody.ui.toast(err instanceof Error ? err.message : String(err))
                            );
                        }}
                      >
                        <GitFork style={{ width: 12, height: 12 }} />
                        {copy.trace.forkBeforeTurn}
                      </Button>
                    ) : null}
                  </div>
                </div>
              </>
            ) : null}

            {trace.counts.unreportedToolTimings > 0 ? (
              <p {...stylex.props(styles.footnote)}>
                {copy.trace.unreportedNote(trace.counts.unreportedToolTimings)}
              </p>
            ) : null}
          </>
        )}
      </Card.Root>
    </div>
  );
}
