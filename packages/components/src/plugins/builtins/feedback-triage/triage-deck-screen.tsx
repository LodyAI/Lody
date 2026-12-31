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
  ChevronDown,
  CircleDot,
  ExternalLink,
  GitPullRequest,
  Inbox,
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
import { Menu } from '@lody/ui/menu';
import { ScrollArea } from '@lody/ui/scroll-area';
import { Select } from '@lody/ui/select';
import { Spinner } from '@lody/ui/spinner';
import { Tabs } from '@lody/ui/tabs';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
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

const styles = stylex.create({
  page: {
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
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingInline: space[6],
    paddingBlock: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: colors.raisedBackground,
    flexShrink: 0,
  },
  topBarGroup: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  titleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  pageTitle: {
    margin: 0,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    letterSpacing: text.headingTracking,
    color: colors.label,
  },
  sourcePills: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1],
  },
  errorBanner: {
    paddingInline: space[6],
    paddingTop: space[3],
    flexShrink: 0,
  },
  stageScroll: {
    flex: '1 1 0%',
    minHeight: 0,
    width: '100%',
  },
  deckStage: {
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '100%',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[4],
    paddingInline: space[6],
    paddingBlock: space[6],
  },
  deckArena: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[4],
    width: '100%',
    maxWidth: '820px',
  },
  sideCueButton: {
    display: { default: 'none', '@media (min-width: 780px)': 'flex' },
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[1.5],
    width: '76px',
    flexShrink: 0,
    paddingBlock: space[3],
    paddingInline: space[2],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.trayBackground,
    },
    color: colors.secondaryLabel,
    cursor: 'pointer',
    transitionProperty: 'background-color, border-color, color, transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  sideCueActiveLeft: {
    color: colors.destructive,
    borderColor: `color-mix(in oklab, ${colors.destructive} 32%, transparent)`,
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 10%, ${colors.raisedBackground})`,
    transform: 'scale(1.05)',
  },
  sideCueActiveRight: {
    color: colors.accent,
    borderColor: `color-mix(in oklab, ${colors.accent} 32%, transparent)`,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 10%, ${colors.raisedBackground})`,
    transform: 'scale(1.05)',
  },
  sideCueLabel: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    textAlign: 'center',
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  cardStack: {
    position: 'relative',
    width: '100%',
    maxWidth: '600px',
    height: 'min(580px, calc(100vh - 290px))',
    minHeight: '380px',
  },
  deckCardBack2: {
    position: 'absolute',
    inset: 0,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.trayBackground,
    transform: 'translate(14px, -14px) scale(0.96)',
    opacity: 0.55,
    pointerEvents: 'none',
  },
  deckCardBack1: {
    position: 'absolute',
    inset: 0,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.raisedBackground,
    transform: 'translate(7px, -7px) scale(0.98)',
    opacity: 0.82,
    pointerEvents: 'none',
  },
  deckCardFront: {
    position: 'relative',
    height: '100%',
    width: '100%',
    display: 'flex',
    flexDirection: 'column',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.popover,
    overflow: 'hidden',
    touchAction: 'pan-y',
    userSelect: 'none',
  },
  deckCardDragging: {
    cursor: 'grabbing',
  },
  deckCardIdle: {
    cursor: 'grab',
    transitionProperty: 'transform, opacity',
    transitionDuration: duration.regular,
    transitionTimingFunction: ease.standard,
  },
  stampOverlay: {
    position: 'absolute',
    top: space[4],
    zIndex: 5,
    paddingBlock: space[1.5],
    paddingInline: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    borderWidth: '2px',
    borderStyle: 'solid',
    fontSize: text.bodySize,
    fontWeight: 700,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
    pointerEvents: 'none',
  },
  stampLeft: {
    right: space[4],
    color: colors.destructive,
    borderColor: colors.destructive,
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 12%, ${colors.raisedBackground})`,
    transform: 'rotate(8deg)',
  },
  stampRight: {
    left: space[4],
    color: colors.accent,
    borderColor: colors.accent,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 12%, ${colors.raisedBackground})`,
    transform: 'rotate(-8deg)',
  },
  cardHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[4],
    paddingTop: space[4],
    paddingBottom: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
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
  cardBodyScroll: {
    flex: '1 1 0%',
    minHeight: 0,
    width: '100%',
  },
  cardBody: {
    paddingInline: space[4],
    paddingBlock: space[4],
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    userSelect: 'text',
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
  },
  summaryBox: {
    paddingInline: space[3],
    paddingBlock: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.label,
  },
  sectionBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  sectionHeading: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
    color: colors.secondaryLabel,
  },
  suggestionChip: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, ${colors.accent} 8%, ${colors.raisedBackground})`,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
  },
  rawExcerptTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    cursor: 'pointer',
  },
  rawExcerptPre: {
    marginTop: space[2],
    marginBottom: 0,
    padding: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
    fontSize: text.captionSize,
    lineHeight: 1.55,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    color: colors.secondaryLabel,
  },
  controlDock: {
    width: '100%',
    maxWidth: '600px',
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
  splitGroup: {
    display: 'inline-flex',
    alignItems: 'stretch',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    overflow: 'hidden',
  },
  splitMain: {
    borderTopRightRadius: 0,
    borderBottomRightRadius: 0,
  },
  splitTrigger: {
    borderTopLeftRadius: 0,
    borderBottomLeftRadius: 0,
    paddingInline: space[2],
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: `color-mix(in oklab, ${colors.background} 22%, transparent)`,
  },
  replyForm: {
    display: 'flex',
    alignItems: 'center',
    width: '100%',
  },
  replyInput: {
    width: '100%',
  },
  deckCounter: {
    textAlign: 'center',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  listContainer: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '860px',
    marginInline: 'auto',
    paddingInline: space[6],
    paddingBlock: space[4],
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  listCard: {
    padding: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.raisedBackground,
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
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
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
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
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    paddingBlock: space[8],
    paddingInline: space[6],
    textAlign: 'center',
    maxWidth: '460px',
    marginInline: 'auto',
  },
  emptyIcon: {
    width: '36px',
    height: '36px',
    color: colors.tertiaryLabel,
  },
  emptyTitle: {
    margin: 0,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    color: colors.label,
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
  },
  icon18: {
    width: '18px',
    height: '18px',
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

  const onCardPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || isInteractiveElement(event.target)) return;
    dragStartRef.current = { x: event.clientX, y: event.clientY, locked: null };
  };

  const onCardPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (start.locked === null) {
      if (Math.abs(dx) < SWIPE_LOCK_PX && Math.abs(dy) < SWIPE_LOCK_PX) return;
      start.locked = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v';
      if (start.locked === 'h') {
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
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

  const dragTransform =
    flyDirection === 'left'
      ? 'translate3d(-120%, 0, 0) rotate(-14deg)'
      : flyDirection === 'right'
        ? 'translate3d(120%, 0, 0) rotate(14deg)'
        : `translate3d(${dragOffset}px, 0, 0) rotate(${(dragOffset * 0.032).toFixed(2)}deg)`;

  const leftProgress = Math.min(1, Math.max(0, -dragOffset / SWIPE_THRESHOLD_PX));
  const rightProgress = Math.min(1, Math.max(0, dragOffset / SWIPE_THRESHOLD_PX));

  const assigneeFilterItems = [
    { value: 'all', label: copy.filter.allAssignees },
    { value: '__unassigned__', label: copy.filter.unassigned },
    ...members.map((member) => ({
      value: member.userId,
      label: member.displayName,
    })),
  ];

  return (
    <div {...stylex.props(styles.page)}>
      <header {...stylex.props(styles.topBar)}>
        <div {...stylex.props(styles.topBarGroup)}>
          <div {...stylex.props(styles.titleGroup)}>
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

          <div {...stylex.props(styles.sourcePills)}>
            {(
              [
                ['all', copy.source.all],
                ['github_issue', `${copy.source.issue} (${counts.github_issue})`],
                ['github_pr', `${copy.source.pr} (${counts.github_pr})`],
                ['lody_feedback', `${copy.source.mcp} (${counts.lody_feedback})`],
              ] as const
            ).map(([value, label]) => (
              <Button
                key={value}
                size="mini"
                variant={sourceFilter === value ? 'secondary' : 'ghost'}
                onClick={() => setSourceFilter(value)}
              >
                {label}
              </Button>
            ))}
          </div>
        </div>

        <div {...stylex.props(styles.topBarGroup)}>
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
              <Select.Trigger size="small" aria-label={copy.filter.assignee}>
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

      <ScrollArea {...stylex.props(styles.stageScroll)}>
        {tab === 'pending' ? (
          frontCard ? (
            <div {...stylex.props(styles.deckStage)}>
              <div {...stylex.props(styles.deckArena)}>
                <button
                  type="button"
                  aria-label={activeSettings.leftAction.label}
                  {...stylex.props(
                    styles.sideCueButton,
                    leftProgress >= 0.6 && styles.sideCueActiveLeft
                  )}
                  onClick={() => triggerSwipeAction(frontCard, 'left')}
                >
                  <ArrowLeft {...stylex.props(styles.icon18)} />
                  <span {...stylex.props(styles.sideCueLabel)}>
                    {activeSettings.leftAction.label}
                  </span>
                </button>

                <div {...stylex.props(styles.cardStack)}>
                  {visibleCards.length > 2 ? <div {...stylex.props(styles.deckCardBack2)} /> : null}
                  {visibleCards.length > 1 ? <div {...stylex.props(styles.deckCardBack1)} /> : null}

                  <article
                    key={frontCard.sourceKey}
                    data-testid="triage-active-card"
                    onPointerDown={onCardPointerDown}
                    onPointerMove={onCardPointerMove}
                    onPointerUp={onCardPointerUp}
                    onPointerCancel={onCardPointerUp}
                    style={{
                      transform: dragTransform,
                      opacity: flyDirection ? 0 : 1,
                    }}
                    {...stylex.props(
                      styles.deckCardFront,
                      dragging ? styles.deckCardDragging : styles.deckCardIdle
                    )}
                  >
                    {leftProgress > 0.15 ? (
                      <div
                        style={{ opacity: leftProgress }}
                        {...stylex.props(styles.stampOverlay, styles.stampLeft)}
                      >
                        {activeSettings.leftAction.label}
                      </div>
                    ) : null}
                    {rightProgress > 0.15 ? (
                      <div
                        style={{ opacity: rightProgress }}
                        {...stylex.props(styles.stampOverlay, styles.stampRight)}
                      >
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
                            {frontCard.priority.toUpperCase()}
                          </Badge>
                        ) : null}
                        {frontCard.repo ? (
                          <span {...stylex.props(styles.subMetaText)}>{frontCard.repo}</span>
                        ) : null}
                        {frontCard.author ? (
                          <span {...stylex.props(styles.subMetaText)}>@{frontCard.author}</span>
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

                    <ScrollArea {...stylex.props(styles.cardBodyScroll)}>
                      <div {...stylex.props(styles.cardBody)}>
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

                        <div {...stylex.props(styles.summaryBox)}>{frontCard.summary}</div>

                        {frontCard.suggestedAction ? (
                          <div {...stylex.props(styles.suggestionChip)}>
                            <Sparkles {...stylex.props(styles.icon14)} />
                            <span>
                              {frontCard.suggestedAction === 'left'
                                ? activeSettings.leftAction.label
                                : frontCard.suggestedAction === 'right'
                                  ? rightPreset.label
                                  : copy.actions.skip}
                              {frontCard.suggestedReason ? ` — ${frontCard.suggestedReason}` : ''}
                            </span>
                          </div>
                        ) : null}

                        {frontCard.background.trim() ? (
                          <section {...stylex.props(styles.sectionBlock)}>
                            <h3 {...stylex.props(styles.sectionHeading)}>
                              {copy.sections.background}
                            </h3>
                            <SkillMarkdownFallback content={frontCard.background} />
                          </section>
                        ) : null}

                        {frontCard.nextSteps.trim() ? (
                          <section {...stylex.props(styles.sectionBlock)}>
                            <h3 {...stylex.props(styles.sectionHeading)}>
                              {copy.sections.nextSteps}
                            </h3>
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
                  </article>
                </div>

                <button
                  type="button"
                  aria-label={rightPreset.label}
                  {...stylex.props(
                    styles.sideCueButton,
                    rightProgress >= 0.6 && styles.sideCueActiveRight
                  )}
                  onClick={() => triggerSwipeAction(frontCard, 'right')}
                >
                  <ArrowRight {...stylex.props(styles.icon18)} />
                  <span {...stylex.props(styles.sideCueLabel)}>{rightPreset.label}</span>
                </button>
              </div>

              <div {...stylex.props(styles.controlDock)}>
                <div {...stylex.props(styles.primaryButtonsRow)}>
                  <Button
                    size="medium"
                    variant="secondary"
                    data-testid="triage-left-action"
                    onClick={() => triggerSwipeAction(frontCard, 'left')}
                  >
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
                            {preset.label}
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
                      <Button
                        type="submit"
                        size="small"
                        variant="secondary"
                        disabled={!replyText.trim()}
                        data-testid="triage-custom-reply-submit"
                      >
                        <Send {...stylex.props(styles.icon14)} />
                        {copy.actions.send}
                      </Button>
                    }
                  />
                </form>

                <div {...stylex.props(styles.deckCounter)}>
                  {copy.status.remaining(visibleCards.length)}
                </div>
              </div>
            </div>
          ) : (
            <div {...stylex.props(styles.emptyState)}>
              <Inbox {...stylex.props(styles.emptyIcon)} />
              <h2 {...stylex.props(styles.emptyTitle)}>{copy.status.emptyDeck}</h2>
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
            <Inbox {...stylex.props(styles.emptyIcon)} />
            <h2 {...stylex.props(styles.emptyTitle)}>{copy.status.emptyList}</h2>
          </div>
        ) : (
          <div {...stylex.props(styles.listContainer)}>
            {visibleCards.map((card) => (
              <div key={card.sourceKey} {...stylex.props(styles.listCard)}>
                <div {...stylex.props(styles.listCardHeader)}>
                  <div {...stylex.props(styles.cardMetaRow)}>
                    <Badge tone="neutral">
                      <SourceIcon kind={card.sourceKind} />
                      {sourceLabel(card.sourceKind, copy)} {card.sourceId}
                    </Badge>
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
