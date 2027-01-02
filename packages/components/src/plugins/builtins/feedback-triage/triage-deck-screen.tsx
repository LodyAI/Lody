import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { cn } from '@lody/views/lib/cn';
import * as stylex from '@stylexjs/stylex';
import { Settings } from 'lucide-react';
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
import { usePlatformCapability } from '@lody/platform/react';
import { Alert } from '@lody/ui/alert';
import { Button } from '@lody/ui/button';
import { ScrollArea } from '@lody/ui/scroll-area';
import { Select } from '@lody/ui/select';
import { Spinner } from '@lody/ui/spinner';
import { Tabs } from '@lody/ui/tabs';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  renderIntakePrompt,
  renderTriagePrompt,
  triageIntakeNeedsRepo,
  type TriageActionPreset,
  type TriageCard,
  type TriageSettings,
  type TriageSortBy,
  type TriageSourceKind,
} from '@lody/shared/plugins/feedback-triage';
import { mainPageAtWindowEdgeAtom, showNavigationSidebarAtom } from '../../../atoms/layout-state';
import { SidebarHistoryControls } from '../../../components/sidebar-history-controls';
import { useMacWindowControlsOverPage } from '../../../hooks/use-mac-window-controls';
import { useIsMobile } from '../../../hooks/use-mobile';
import {
  WINDOW_DRAG_EXEMPT_CLASS,
  useMacTrafficLightRowPadStyle,
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '../../../ui/window-drag-region';
import { isGitHubOperationTokenConnectionLostError } from '../../../lib/github-token';
import { toast } from '../../../lib/toast';
import { getFeedbackTriageCopy, getTriageSortOptions, type FeedbackTriageCopy } from './copy';
import {
  applyCardActionDescriptor,
  deleteCardDescriptor,
  getDeckDescriptor,
  triageMachineInstallations,
} from './descriptors';
import { setTriagePullRequestState, type TriagePullRequest } from './pull-request';
import { TriageDeck } from './triage-deck';
import { TriageEmptyDeck } from './triage-empty';
import { TriageList } from './triage-list';

type DeckTab = 'pending' | 'dispatched' | 'skipped' | 'all';
type SourceFilter = 'all' | TriageSourceKind;

const DECK_TABS: readonly DeckTab[] = ['pending', 'dispatched', 'skipped', 'all'];

const styles = stylex.create({
  page: {
    height: '100%',
    width: '100%',
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: colors.background,
    color: colors.label,
    overflow: 'hidden',
  },
  bar: {
    boxSizing: 'border-box',
    minHeight: '52px',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: space[6],
    rowGap: space[2],
    paddingLeft: space[4],
    paddingRight: space[4],
    paddingTop: space[2],
    paddingBottom: space[2],
    flexShrink: 0,
  },
  barBesideTrafficLights: { paddingLeft: '100px' },
  sidebarToggle: { marginInlineStart: '-4px' },
  barGroup: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  title: {
    margin: 0,
    marginInlineEnd: space[2],
    fontSize: text.calloutSize,
    lineHeight: text.calloutLeading,
    fontWeight: 600,
    letterSpacing: text.headingTracking,
    color: colors.label,
    whiteSpace: 'nowrap',
  },
  count: {
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  select: { width: 'auto', flexShrink: 0 },
  sourceOption: {
    display: 'flex',
    justifyContent: 'space-between',
    gap: space[4],
    width: '100%',
  },
  sourceCount: { color: colors.secondaryLabel, fontVariantNumeric: 'tabular-nums' },
  error: { paddingInline: space[4], paddingBottom: space[2], flexShrink: 0 },
  stage: { position: 'relative', flex: '1 1 0%', minHeight: 0, width: '100%' },
  fill: { height: '100%', width: '100%' },
  notice: {
    boxSizing: 'border-box',
    height: '100%',
    maxWidth: '480px',
    marginInline: 'auto',
    padding: space[6],
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[4],
  },
  icon: { width: '14px', height: '14px', flexShrink: 0 },
});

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

/**
 * The shell lays a window-drag strip over the top of every page. The bar joins
 * it and its controls opt out, or the strip takes their clicks.
 */
function DeckBar({ children }: { children: ReactNode }) {
  const isMobile = useIsMobile();
  const atWindowEdge = useAtomValue(mainPageAtWindowEdgeAtom);
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);
  const windowDragStyle = useWindowDragRegionStyle();
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const windowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle();
  const macTrafficLightRowPadStyle = useMacTrafficLightRowPadStyle({ insideWorkspaceFrame: true });
  const macControlsOverPage = useMacWindowControlsOverPage();
  const showSidebarToggle = !isMobile && atWindowEdge;

  return (
    <header
      {...stylex.props(
        styles.bar,
        showSidebarToggle && macControlsOverPage && styles.barBesideTrafficLights,
        windowDragStyle,
        windowsCaptionPadStyle,
        windowsCaptionRowPadStyle,
        macTrafficLightRowPadStyle
      )}
    >
      {showSidebarToggle ? (
        <SidebarHistoryControls
          onToggleSidebar={() => showNavigationSidebar()}
          className={cn(stylex.props(styles.sidebarToggle).className, WINDOW_DRAG_EXEMPT_CLASS)}
        />
      ) : null}
      {children}
    </header>
  );
}

function BarGroup({ children }: { children: ReactNode }) {
  return (
    <div className={cn(stylex.props(styles.barGroup).className, WINDOW_DRAG_EXEMPT_CLASS)}>
      {children}
    </div>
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
  const canActOnGitHub = usePlatformCapability('githubIntegration');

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

  const deckQuery = useQuery(machine, getDeckDescriptor, {
    status: tab,
    sourceKind: sourceFilter,
    ...(assigneeFilter !== 'all' ? { assigneeUserId: assigneeFilter } : {}),
    ...(sortByOverride ? { sortBy: sortByOverride } : {}),
  });
  const applyAction = useMutation(machine, applyCardActionDescriptor);
  const deleteCard = useMutation(machine, deleteCardDescriptor);

  useEffect(() => {
    if (deckQuery.status !== 'ready' || optimisticHidden.size === 0) return;
    const present = new Set(deckQuery.data.cards.map((card) => card.sourceKey));
    const stillPresent = [...optimisticHidden].filter((key) => present.has(key));
    if (stillPresent.length !== optimisticHidden.size) {
      setOptimisticHidden(new Set(stillPresent));
    }
  }, [deckQuery, optimisticHidden]);

  const deckData = deckQuery.status === 'ready' ? deckQuery.data : null;
  // Changing a tab, filter or sort starts a new query. The bar keeps the last
  // counts meanwhile, so only the stage waits.
  const [lastCounts, setLastCounts] = useState(deckData?.counts ?? null);
  useEffect(() => {
    if (deckQuery.status !== 'ready') return;
    const next = deckQuery.data.counts;
    setLastCounts((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, [deckQuery]);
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

  const handleDecide = useCallback(
    (card: TriageCard, direction: 'left' | 'right', preset: TriageActionPreset) => {
      void dispatchCardToAgent(card, {
        direction,
        actionLabel: preset.label,
        promptTemplate: preset.promptTemplate,
        roleId: preset.roleId,
      });
    },
    [dispatchCardToAgent]
  );

  const handleReply = useCallback(
    (card: TriageCard, reply: string) => {
      if (!settings) return;
      void dispatchCardToAgent(card, {
        direction: 'reply',
        actionLabel: copy.actions.customReplyAction,
        promptTemplate: settings.customReplyTemplate,
        reply,
      });
    },
    [copy.actions.customReplyAction, dispatchCardToAgent, settings]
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

  const reopenPr = useCallback(
    async (card: TriageCard, pr: TriagePullRequest) => {
      setErrorBanner(null);
      try {
        await setTriagePullRequestState(workspaceId, pr, 'open');
        await applyAction.mutate({ kind: 'restore', sourceKey: card.sourceKey });
        revealOptimistically(card.sourceKey);
      } catch (err) {
        setErrorBanner(
          copy.status.prReopenFailed(pr.number, err instanceof Error ? err.message : String(err))
        );
      }
    },
    [applyAction, copy.status, revealOptimistically, workspaceId]
  );

  const handleClosePr = useCallback(
    async (card: TriageCard, pr: TriagePullRequest) => {
      setErrorBanner(null);
      hideOptimistically(card.sourceKey);
      try {
        const { merged } = await setTriagePullRequestState(workspaceId, pr, 'closed');
        await applyAction.mutate({
          kind: 'archive',
          sourceKey: card.sourceKey,
          note: merged ? 'Pull request already merged' : 'Pull request closed',
        });
        if (merged) toast(copy.status.prAlreadyMerged(pr.number));
        else {
          toast.success(copy.status.prClosed(pr.number), {
            action: { label: copy.actions.reopenPr, onClick: () => void reopenPr(card, pr) },
          });
        }
      } catch (err) {
        revealOptimistically(card.sourceKey);
        // The host already shows that it is reconnecting.
        if (isGitHubOperationTokenConnectionLostError(err)) return;
        setErrorBanner(
          copy.status.prCloseFailed(pr.number, err instanceof Error ? err.message : String(err))
        );
      }
    },
    [
      applyAction,
      copy.actions.reopenPr,
      copy.status,
      hideOptimistically,
      reopenPr,
      revealOptimistically,
      workspaceId,
    ]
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
    if (triageIntakeNeedsRepo(settings)) {
      lody.ui.toast(copy.status.intakeNeedsRepo);
      lody.settings.open();
      return;
    }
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
      setErrorBanner(copy.status.intakeFailed(err instanceof Error ? err.message : String(err)));
    } finally {
      setIntakePending(false);
    }
  }, [copy.status, intakePending, lody, machine, settings]);

  const openSession = useCallback(
    (sessionId: string) => {
      lody.sessions.open({
        workspaceId,
        machineId: machine.machineId,
        sessionId,
      } as SessionRef);
    },
    [lody, machine.machineId, workspaceId]
  );

  if (deckQuery.status === 'unavailable') {
    return (
      <div {...stylex.props(styles.notice)}>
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
      <div {...stylex.props(styles.notice)}>
        <Alert.Root tone="danger">
          <Alert.Description>{deckQuery.message}</Alert.Description>
        </Alert.Root>
        <Button size="small" variant="secondary" onClick={deckQuery.refresh}>
          {copy.actions.retry}
        </Button>
      </div>
    );
  }

  const counts = deckData?.counts ?? lastCounts;
  if (!counts) {
    return (
      <div {...stylex.props(styles.notice)}>
        <Spinner />
      </div>
    );
  }

  const sortOptions = getTriageSortOptions(copy);
  const activeSort: TriageSortBy =
    sortByOverride ?? (tab === 'pending' ? (settings?.defaultSortBy ?? 'priority') : 'updated');
  const filtered = sourceFilter !== 'all' || assigneeFilter !== 'all';
  const clearFilters = () => {
    setSourceFilter('all');
    setAssigneeFilter('all');
  };

  const tabLabels: Record<DeckTab, { label: string; count?: number }> = {
    // A card decided a moment ago is gone from the deck, so it leaves the count too.
    pending: { label: copy.tabs.deck, count: Math.max(0, counts.pending - optimisticHidden.size) },
    dispatched: { label: copy.tabs.dispatched, count: counts.dispatched },
    skipped: { label: copy.tabs.skipped, count: counts.skipped },
    all: { label: copy.tabs.all },
  };

  const sourceItems: Array<{ value: SourceFilter; label: string; count?: number }> = [
    { value: 'all', label: copy.filter.allSources },
    { value: 'github_issue', label: copy.source.issue, count: counts.github_issue },
    { value: 'github_pr', label: copy.source.pr, count: counts.github_pr },
    { value: 'lody_feedback', label: copy.source.mcp, count: counts.lody_feedback },
    ...(counts.custom > 0
      ? [{ value: 'custom' as const, label: copy.source.custom, count: counts.custom }]
      : []),
  ];

  const assigneeItems = [
    { value: 'all', label: copy.filter.allAssignees },
    { value: '__unassigned__', label: copy.filter.unassigned },
    ...members.map((member) => ({ value: member.userId, label: member.displayName })),
  ];

  let stage;
  if (!deckData || !settings || !activeRightAction) {
    stage = (
      <div {...stylex.props(styles.notice)}>
        <Spinner />
      </div>
    );
  } else if (visibleCards.length === 0) {
    stage = (
      <TriageEmptyDeck
        copy={copy}
        kind={filtered ? 'filtered' : tab === 'pending' ? 'reviewed' : 'list'}
        dispatched={counts.dispatched}
        skipped={counts.skipped}
        intakePending={intakePending}
        onClearFilters={clearFilters}
        onIntake={() => void handleStartIntake()}
        onReviewSkipped={() => setTab('skipped')}
      />
    );
  } else if (tab === 'pending') {
    stage = (
      <TriageDeck
        cards={visibleCards}
        settings={settings}
        rightAction={activeRightAction}
        copy={copy}
        members={members}
        replyText={replyText}
        onReplyTextChange={setReplyText}
        onDecide={handleDecide}
        onChooseRightAction={setSelectedRightId}
        onReply={handleReply}
        onSkip={handleSkip}
        onClosePr={canActOnGitHub ? handleClosePr : undefined}
        onAssign={handleAssign}
        onOpenSession={openSession}
      />
    );
  } else {
    stage = (
      <ScrollArea {...stylex.props(styles.fill)}>
        <TriageList
          cards={visibleCards}
          copy={copy}
          members={members}
          onAssign={handleAssign}
          onRestore={handleRestore}
          onDelete={handleDelete}
          onOpenSession={openSession}
        />
      </ScrollArea>
    );
  }

  return (
    <div {...stylex.props(styles.page)}>
      <DeckBar>
        <BarGroup>
          <h1 {...stylex.props(styles.title)}>{copy.title}</h1>
          <Tabs.Root
            value={tab}
            onValueChange={(next) => {
              const chosen = DECK_TABS.find((item) => item === next);
              if (chosen) setTab(chosen);
            }}
          >
            <Tabs.List size="small">
              {DECK_TABS.map((value) => (
                <Tabs.Tab key={value} value={value}>
                  {tabLabels[value].label}
                  {tabLabels[value].count ? (
                    <span {...stylex.props(styles.count)}>{tabLabels[value].count}</span>
                  ) : null}
                </Tabs.Tab>
              ))}
            </Tabs.List>
          </Tabs.Root>
        </BarGroup>

        <BarGroup>
          <Select.Root
            items={sourceItems}
            value={sourceFilter}
            onValueChange={(next) => {
              if (next) setSourceFilter(next);
            }}
          >
            <Select.Trigger size="small" aria-label={copy.filter.source} xstyle={styles.select}>
              <Select.Value />
            </Select.Trigger>
            <Select.Content>
              {sourceItems.map((item) => (
                <Select.Item key={item.value} value={item.value}>
                  <span {...stylex.props(styles.sourceOption)}>
                    {item.label}
                    {item.count === undefined ? null : (
                      <span {...stylex.props(styles.sourceCount)}>{item.count}</span>
                    )}
                  </span>
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>

          {members.length > 0 ? (
            <Select.Root
              items={assigneeItems}
              value={assigneeFilter}
              onValueChange={(next) => {
                if (next) setAssigneeFilter(next);
              }}
            >
              <Select.Trigger size="small" aria-label={copy.filter.assignee} xstyle={styles.select}>
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {assigneeItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          ) : null}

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
              xstyle={styles.select}
            >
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

          {intakeSession ? (
            <Button size="small" variant="ghost" onClick={() => lody.sessions.open(intakeSession)}>
              {copy.actions.openIntake}
            </Button>
          ) : null}

          <Button
            size="small"
            variant="secondary"
            disabled={intakePending || !settings}
            onClick={() => void handleStartIntake()}
          >
            {intakePending ? copy.actions.syncing : copy.actions.syncCards}
          </Button>

          <Button
            icon
            size="small"
            variant="ghost"
            aria-label={copy.actions.openSettings}
            title={copy.actions.openSettings}
            onClick={() => lody.settings.open()}
          >
            <Settings {...stylex.props(styles.icon)} />
          </Button>
        </BarGroup>
      </DeckBar>

      {errorBanner ? (
        <div {...stylex.props(styles.error)}>
          <Alert.Root tone="danger">
            <Alert.Description>{errorBanner}</Alert.Description>
          </Alert.Root>
        </div>
      ) : null}

      <div {...stylex.props(styles.stage)}>{stage}</div>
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
      <div {...stylex.props(styles.notice)}>
        <Spinner />
      </div>
    );
  }

  if (!targetRow || targetRow.presence !== 'online') {
    return (
      <div {...stylex.props(styles.notice)}>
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
