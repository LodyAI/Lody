import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { cn } from '@lody/views/lib/cn';
import * as stylex from '@stylexjs/stylex';
import { Settings, Trash2 } from 'lucide-react';
import type { CreateSessionRequest } from '@lody/plugin-sdk';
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
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { ScrollArea } from '@lody/ui/scroll-area';
import { Select } from '@lody/ui/select';
import { Spinner } from '@lody/ui/spinner';
import { Tabs } from '@lody/ui/tabs';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  FEEDBACK_TRIAGE_DESCRIPTORS,
  FEEDBACK_TRIAGE_PLUGIN_ID,
  renderIntakePrompt,
  renderTriagePrompt,
  resolveTriageSortBy,
  TRIAGE_UNASSIGNED_FILTER,
  triageCardDispatch,
  triageIntakeNeedsRepo,
  type TriageActionPreset,
  type TriageCard,
  type TriageDeckCounts,
  type TriageSettings,
  type TriageSortBy,
  type TriageSourceKind,
} from '@lody/shared/plugins/feedback-triage';
import { mainPageAtWindowEdgeAtom, showNavigationSidebarAtom } from '../../../atoms/layout-state';
import { renderInlineMarkdown } from '../../../components/settings/skill-markdown';
import { SidebarHistoryControls } from '../../../components/sidebar-history-controls';
import { useMacWindowControlsOverPage } from '../../../hooks/use-mac-window-controls';
import { useIsMobile } from '../../../hooks/use-mobile';
import { isGitHubOperationTokenConnectionLostError } from '../../../lib/github-token';
import { toast } from '../../../lib/toast';
import {
  WINDOW_DRAG_EXEMPT_CLASS,
  useMacTrafficLightRowPadStyle,
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '../../../ui/window-drag-region';
import { usePluginTargetMachine } from '../plugin-machines';
import { AssignMenu, CardDate, PriorityBadge, SourceMark } from './card-parts';
import { getTriageSortOptions, useFeedbackTriageCopy, type FeedbackTriageCopy } from './copy';
import { setTriagePullRequestState, type TriagePullRequest } from './pull-request';
import { TriageDeck, TriageEmptyDeck } from './triage-deck';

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
  // Non-pending record list.
  listPage: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '880px',
    marginInline: 'auto',
    paddingInline: space[4],
    paddingBlock: space[4],
  },
  records: {
    margin: 0,
    padding: 0,
    listStyleType: 'none',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    overflow: 'hidden',
  },
  row: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    paddingInline: space[4],
    paddingBlock: space[3],
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
  },
  rowRuled: {
    backgroundImage: `linear-gradient(${colors.separator}, ${colors.separator})`,
    backgroundSize: 'calc(100% - 32px) 1px',
    backgroundPosition: '16px 0',
    backgroundRepeat: 'no-repeat',
  },
  rowHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  rowGroup: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  rowActions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[1] },
  rowDate: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  rowTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    color: colors.label,
  },
  rowSummary: {
    margin: 0,
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
    overflow: 'hidden',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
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

export function buildTriageSessionRequest(
  machine: MachineRef,
  settings: TriageSettings,
  card: TriageCard,
  params: {
    promptTemplate: string;
    roleId?: string;
    reply?: string;
    requestId: string;
  }
): { target: MachineRef | ProjectRef; request: CreateSessionRequest; renderedPrompt: string } {
  const renderedPrompt = renderTriagePrompt(params.promptTemplate, card, { reply: params.reply });
  const roleId = params.roleId ?? settings.defaultRoleId;
  const target = resolveSessionTarget(machine, settings);
  const request: CreateSessionRequest = {
    requestId: params.requestId,
    ...(roleId ? { roleId } : {}),
    prompt: renderedPrompt,
    ...(card.sourceKind === 'github_pr' && card.url ? { pullRequestUrl: card.url } : {}),
  };
  return { target, request, renderedPrompt };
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

function Notice({
  tone,
  message,
  actionLabel,
  onAction,
}: {
  tone: 'warning' | 'danger';
  message: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <div {...stylex.props(styles.notice)}>
      <Alert.Root tone={tone}>
        <Alert.Description>{message}</Alert.Description>
      </Alert.Root>
      <Button size="small" variant="secondary" onClick={onAction}>
        {actionLabel}
      </Button>
    </div>
  );
}

function statusLabel(card: TriageCard, copy: FeedbackTriageCopy): string {
  switch (card.status) {
    case 'dispatched':
      return card.dispatch.actionLabel;
    case 'skipped':
      return copy.tabs.skipped;
    case 'archived':
      return copy.status.archived;
    case 'pending':
      return copy.status.pending;
  }
}

type OpState = 'in-flight' | 'settled';

interface DeckOverlayState {
  pendingOps: ReadonlyMap<string, OpState>;
  replyByCard: Readonly<Record<string, string>>;
  errorBanner: string | null;
}

type DeckOverlayAction =
  | { type: 'start'; sourceKey: string; clearReply?: boolean }
  | { type: 'settle'; sourceKey: string }
  | { type: 'rollback'; sourceKey: string; restoreReply?: string; error?: string | null }
  | { type: 'reconcile'; presentKeys: ReadonlySet<string> }
  | { type: 'set_reply'; sourceKey: string; text: string }
  | { type: 'set_error'; error: string | null };

const INITIAL_OVERLAY: DeckOverlayState = {
  pendingOps: new Map(),
  replyByCard: {},
  errorBanner: null,
};

function overlayReducer(state: DeckOverlayState, action: DeckOverlayAction): DeckOverlayState {
  switch (action.type) {
    case 'start': {
      const pendingOps = new Map(state.pendingOps);
      pendingOps.set(action.sourceKey, 'in-flight');
      if (!action.clearReply || !(action.sourceKey in state.replyByCard)) {
        return { ...state, pendingOps, errorBanner: null };
      }
      const { [action.sourceKey]: _removed, ...replyByCard } = state.replyByCard;
      return { pendingOps, replyByCard, errorBanner: null };
    }
    case 'settle': {
      if (!state.pendingOps.has(action.sourceKey)) return state;
      const pendingOps = new Map(state.pendingOps);
      pendingOps.set(action.sourceKey, 'settled');
      return { ...state, pendingOps };
    }
    case 'rollback': {
      const pendingOps = new Map(state.pendingOps);
      pendingOps.delete(action.sourceKey);
      const replyByCard =
        action.restoreReply && !state.replyByCard[action.sourceKey]
          ? { ...state.replyByCard, [action.sourceKey]: action.restoreReply }
          : state.replyByCard;
      return {
        pendingOps,
        replyByCard,
        errorBanner: action.error !== undefined ? action.error : state.errorBanner,
      };
    }
    case 'reconcile': {
      let changed = false;
      const pendingOps = new Map<string, OpState>();
      for (const [key, opState] of state.pendingOps) {
        // Keep in-flight cards hidden even across tab switches; only drop settled keys once absent.
        if (opState === 'in-flight' || action.presentKeys.has(key)) {
          pendingOps.set(key, opState);
        } else {
          changed = true;
        }
      }
      return changed ? { ...state, pendingOps } : state;
    }
    case 'set_reply':
      return {
        ...state,
        replyByCard: { ...state.replyByCard, [action.sourceKey]: action.text },
      };
    case 'set_error':
      return { ...state, errorBanner: action.error };
  }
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
  const [sortByByTab, setSortByByTab] = useState<Partial<Record<DeckTab, TriageSortBy>>>({});
  const [intakeSession, setIntakeSession] = useState<SessionRef | null>(null);
  const [intakePending, setIntakePending] = useState(false);
  const [overlay, dispatchOverlay] = useReducer(overlayReducer, INITIAL_OVERLAY);

  // If `sessions.create` succeeds but `applyCardAction` fails, remember the
  // created session ID so a retry records it instead of spawning a duplicate.
  const orphanSessionsRef = useRef(new Map<string, string>());
  // Keep last ready counts & settings across tab/filter queries so header controls stay stable.
  const lastReadyRef = useRef<{ counts: TriageDeckCounts; settings: TriageSettings } | null>(null);

  const tabSortOverride = sortByByTab[tab];

  const deckQuery = useQuery(machine, FEEDBACK_TRIAGE_DESCRIPTORS.getDeck, {
    status: tab,
    sourceKind: sourceFilter,
    ...(assigneeFilter !== 'all' ? { assigneeUserId: assigneeFilter } : {}),
    ...(tabSortOverride ? { sortBy: tabSortOverride } : {}),
  });
  const applyAction = useMutation(machine, FEEDBACK_TRIAGE_DESCRIPTORS.applyCardAction);
  const deleteCard = useMutation(machine, FEEDBACK_TRIAGE_DESCRIPTORS.deleteCard);

  const deckData = deckQuery.status === 'ready' ? deckQuery.data : null;
  if (deckData) {
    lastReadyRef.current = { counts: deckData.counts, settings: deckData.settings };
  }

  useEffect(() => {
    if (!deckData || tab !== 'pending' || overlay.pendingOps.size === 0) return;
    const presentKeys = new Set(deckData.cards.map((card) => card.sourceKey));
    dispatchOverlay({ type: 'reconcile', presentKeys });
  }, [deckData, overlay.pendingOps.size, tab]);

  const settings = deckData?.settings ?? lastReadyRef.current?.settings ?? null;

  const visibleCards = useMemo(() => {
    if (!deckData) return [];
    if (tab !== 'pending') return deckData.cards;
    return deckData.cards.filter((card) => !overlay.pendingOps.has(card.sourceKey));
  }, [deckData, overlay.pendingOps, tab]);

  const hiddenPendingCount = useMemo(() => {
    if (!deckData || tab !== 'pending') return 0;
    let hidden = 0;
    for (const card of deckData.cards) {
      if (overlay.pendingOps.has(card.sourceKey)) hidden += 1;
    }
    return hidden;
  }, [deckData, overlay.pendingOps, tab]);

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
      const { target, request, renderedPrompt } = buildTriageSessionRequest(
        machine,
        settings,
        card,
        {
          promptTemplate: params.promptTemplate,
          roleId: params.roleId,
          reply: params.reply,
          requestId: `feedback-triage:${card.sourceKey}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
        }
      );

      dispatchOverlay({
        type: 'start',
        sourceKey: card.sourceKey,
        clearReply: params.direction === 'reply',
      });

      try {
        let sessionId = orphanSessionsRef.current.get(card.sourceKey);
        if (!sessionId) {
          const createdSession = await lody.sessions.create(target, request);
          sessionId = createdSession.sessionId;
          orphanSessionsRef.current.set(card.sourceKey, sessionId);
        }
        await applyAction.mutate({
          kind: 'dispatch',
          sourceKey: card.sourceKey,
          direction: params.direction,
          actionLabel: params.actionLabel,
          prompt: renderedPrompt,
          ...(params.reply ? { note: params.reply } : {}),
          sessionId,
        });
        orphanSessionsRef.current.delete(card.sourceKey);
        dispatchOverlay({ type: 'settle', sourceKey: card.sourceKey });
        lody.ui.toast(copy.status.dispatchedToast(params.actionLabel));
      } catch (err) {
        dispatchOverlay({
          type: 'rollback',
          sourceKey: card.sourceKey,
          restoreReply: params.direction === 'reply' ? params.reply : undefined,
          error: copy.status.dispatchFailed(
            params.actionLabel,
            err instanceof Error ? err.message : String(err)
          ),
        });
      }
    },
    [applyAction, copy.status, lody, machine, settings]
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
      dispatchOverlay({ type: 'start', sourceKey: card.sourceKey });
      try {
        await applyAction.mutate({ kind: 'skip', sourceKey: card.sourceKey });
        dispatchOverlay({ type: 'settle', sourceKey: card.sourceKey });
      } catch (err) {
        dispatchOverlay({
          type: 'rollback',
          sourceKey: card.sourceKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [applyAction]
  );

  const reopenPr = useCallback(
    async (card: TriageCard, pr: TriagePullRequest) => {
      dispatchOverlay({ type: 'set_error', error: null });
      try {
        await setTriagePullRequestState(workspaceId, pr, 'open');
        await applyAction.mutate({ kind: 'restore', sourceKey: card.sourceKey });
        dispatchOverlay({ type: 'rollback', sourceKey: card.sourceKey, error: null });
      } catch (err) {
        dispatchOverlay({
          type: 'set_error',
          error: copy.status.prReopenFailed(
            pr.number,
            err instanceof Error ? err.message : String(err)
          ),
        });
      }
    },
    [applyAction, copy.status, workspaceId]
  );

  const handleClosePr = useCallback(
    async (card: TriageCard, pr: TriagePullRequest) => {
      dispatchOverlay({ type: 'start', sourceKey: card.sourceKey });
      try {
        const { merged } = await setTriagePullRequestState(workspaceId, pr, 'closed');
        await applyAction.mutate({
          kind: 'archive',
          sourceKey: card.sourceKey,
          note: merged ? 'Pull request already merged' : 'Pull request closed',
        });
        dispatchOverlay({ type: 'settle', sourceKey: card.sourceKey });
        if (merged) toast(copy.status.prAlreadyMerged(pr.number));
        else {
          toast.success(copy.status.prClosed(pr.number), {
            action: { label: copy.actions.reopenPr, onClick: () => void reopenPr(card, pr) },
          });
        }
      } catch (err) {
        dispatchOverlay({
          type: 'rollback',
          sourceKey: card.sourceKey,
          // The host already shows that it is reconnecting.
          error: isGitHubOperationTokenConnectionLostError(err)
            ? null
            : copy.status.prCloseFailed(
                pr.number,
                err instanceof Error ? err.message : String(err)
              ),
        });
      }
    },
    [applyAction, copy.actions.reopenPr, copy.status, reopenPr, workspaceId]
  );

  const handleAssign = useCallback(
    async (card: TriageCard, member: WorkspaceMemberSummary | null) => {
      dispatchOverlay({ type: 'set_error', error: null });
      try {
        await applyAction.mutate({
          kind: 'assign',
          sourceKey: card.sourceKey,
          assignee: member ? { userId: member.userId, name: member.displayName } : null,
        });
      } catch (err) {
        dispatchOverlay({
          type: 'set_error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [applyAction]
  );

  const handleRestore = useCallback(
    async (card: TriageCard) => {
      dispatchOverlay({ type: 'set_error', error: null });
      try {
        await applyAction.mutate({ kind: 'restore', sourceKey: card.sourceKey });
      } catch (err) {
        dispatchOverlay({
          type: 'set_error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [applyAction]
  );

  const handleDelete = useCallback(
    async (card: TriageCard) => {
      dispatchOverlay({ type: 'set_error', error: null });
      try {
        await deleteCard.mutate({ sourceKey: card.sourceKey });
      } catch (err) {
        dispatchOverlay({
          type: 'set_error',
          error: err instanceof Error ? err.message : String(err),
        });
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
    dispatchOverlay({ type: 'set_error', error: null });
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
      dispatchOverlay({
        type: 'set_error',
        error: copy.status.intakeFailed(err instanceof Error ? err.message : String(err)),
      });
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
      <Notice
        tone="warning"
        message={copy.status.machineDisabled}
        actionLabel={copy.actions.openSettings}
        onAction={() => lody.settings.open()}
      />
    );
  }

  if (deckQuery.status === 'error') {
    return (
      <Notice
        tone="danger"
        message={deckQuery.message}
        actionLabel={copy.actions.retry}
        onAction={deckQuery.refresh}
      />
    );
  }

  const counts = deckData?.counts ?? lastReadyRef.current?.counts ?? null;
  if (!counts || !settings) {
    return (
      <div {...stylex.props(styles.notice)}>
        <Spinner />
      </div>
    );
  }

  const sortOptions = getTriageSortOptions(copy);
  const activeSort = resolveTriageSortBy(tab, tabSortOverride, settings);
  const filtered = sourceFilter !== 'all' || assigneeFilter !== 'all';
  const clearFilters = () => {
    setSourceFilter('all');
    setAssigneeFilter('all');
  };

  const tabLabels: Record<DeckTab, { label: string; count?: number }> = {
    // A card decided a moment ago is gone from the deck, so it leaves the count too.
    pending: { label: copy.tabs.deck, count: Math.max(0, counts.pending - hiddenPendingCount) },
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
    { value: TRIAGE_UNASSIGNED_FILTER, label: copy.filter.unassigned },
    ...members.map((member) => ({ value: member.userId, label: member.displayName })),
  ];

  const frontKey = visibleCards[0]?.sourceKey;
  const activeReply = frontKey ? (overlay.replyByCard[frontKey] ?? '') : '';

  let stage;
  if (!deckData) {
    stage = (
      <div {...stylex.props(styles.notice)}>
        <Spinner />
      </div>
    );
  } else if (tab === 'pending' && (!filtered || visibleCards.length > 0)) {
    // Keep TriageDeck mounted on the unfiltered pending tab even at 0 cards
    // so the final card's departure flight plays out over the empty outline.
    stage = (
      <TriageDeck
        cards={visibleCards}
        settings={settings}
        copy={copy}
        members={members}
        replyText={activeReply}
        emptyState={{
          dispatched: counts.dispatched,
          skipped: counts.skipped,
          intakePending,
          onIntake: () => void handleStartIntake(),
          onReviewSkipped: () => setTab('skipped'),
        }}
        onReplyTextChange={(text) => {
          if (frontKey) dispatchOverlay({ type: 'set_reply', sourceKey: frontKey, text });
        }}
        onDecide={handleDecide}
        onReply={handleReply}
        onSkip={handleSkip}
        onClosePr={canActOnGitHub ? handleClosePr : undefined}
        onAssign={handleAssign}
        onOpenSession={openSession}
      />
    );
  } else if (visibleCards.length === 0) {
    stage = (
      <TriageEmptyDeck
        copy={copy}
        kind={filtered ? 'filtered' : 'list'}
        dispatched={counts.dispatched}
        skipped={counts.skipped}
        intakePending={intakePending}
        onClearFilters={clearFilters}
        onIntake={() => void handleStartIntake()}
        onReviewSkipped={() => setTab('skipped')}
      />
    );
  } else {
    stage = (
      <ScrollArea {...stylex.props(styles.fill)}>
        <div {...stylex.props(styles.listPage)}>
          <ul {...stylex.props(styles.records)}>
            {visibleCards.map((card, index) => {
              const sessionId = triageCardDispatch(card)?.sessionId;
              return (
                <li
                  key={card.sourceKey}
                  {...stylex.props(styles.row, index > 0 && styles.rowRuled)}
                >
                  <div {...stylex.props(styles.rowHead)}>
                    <div {...stylex.props(styles.rowGroup)}>
                      <SourceMark
                        kind={card.sourceKind}
                        sourceId={card.sourceId}
                        url={card.url}
                        copy={copy}
                      />
                      <PriorityBadge priority={card.priority} />
                      <Badge tone={card.status === 'dispatched' ? 'running' : 'neutral'}>
                        {statusLabel(card, copy)}
                      </Badge>
                      <span {...stylex.props(styles.rowDate)}>
                        <CardDate card={card} copy={copy} />
                      </span>
                    </div>
                    <div {...stylex.props(styles.rowActions)}>
                      {sessionId ? (
                        <Button
                          size="mini"
                          variant="secondary"
                          onClick={() => openSession(sessionId)}
                        >
                          {copy.actions.openSession}
                        </Button>
                      ) : null}
                      {card.status !== 'pending' ? (
                        <Button
                          size="mini"
                          variant="ghost"
                          onClick={() => void handleRestore(card)}
                        >
                          {copy.actions.restore}
                        </Button>
                      ) : null}
                      <AssignMenu
                        card={card}
                        members={members}
                        copy={copy}
                        onAssign={(targetCard, member) => void handleAssign(targetCard, member)}
                      />
                      <Button
                        icon
                        size="mini"
                        variant="ghost"
                        aria-label={copy.actions.delete}
                        title={copy.actions.delete}
                        onClick={() => void handleDelete(card)}
                      >
                        <Trash2 {...stylex.props(styles.icon)} />
                      </Button>
                    </div>
                  </div>
                  <h3 {...stylex.props(styles.rowTitle)}>{card.title}</h3>
                  <p {...stylex.props(styles.rowSummary)}>
                    {renderInlineMarkdown(card.summary, 'summary')}
                  </p>
                </li>
              );
            })}
          </ul>
        </div>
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
              if (next) setSortByByTab((prev) => ({ ...prev, [tab]: next }));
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

      {overlay.errorBanner ? (
        <div {...stylex.props(styles.error)}>
          <Alert.Root tone="danger">
            <Alert.Description>{overlay.errorBanner}</Alert.Description>
          </Alert.Root>
        </div>
      ) : null}

      <div {...stylex.props(styles.stage)}>{stage}</div>
    </div>
  );
}

export function FeedbackTriageScreen({ workspace }: ScreenProps) {
  const copy = useFeedbackTriageCopy();
  const lody = useLody();
  const { loading, targetRow } = usePluginTargetMachine(workspace, FEEDBACK_TRIAGE_PLUGIN_ID);
  const members = useLodyQuery(workspace, lodyQueries.members);

  if (loading) {
    return (
      <div {...stylex.props(styles.notice)}>
        <Spinner />
      </div>
    );
  }

  if (!targetRow || targetRow.presence !== 'online') {
    return (
      <Notice
        tone="warning"
        message={copy.status.noOnlineMachine}
        actionLabel={copy.actions.openSettings}
        onAction={() => lody.settings.open()}
      />
    );
  }

  return (
    <ActiveDeckBody
      key={targetRow.machine.machineId}
      machine={targetRow.machine}
      workspaceId={workspace.workspaceId}
      members={members.status === 'ready' ? members.data.items : []}
      copy={copy}
    />
  );
}
