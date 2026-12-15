import * as stylex from '@stylexjs/stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { Button } from '@lody/ui/button';
import { toast } from '@/lib/toast';
import {
  canManageWorkspaceBot,
  DEFAULT_BOT_NAME,
  getServerNow,
  LODY_PRESENCE_TTL_MS,
  readSessionBotId,
  type SessionId,
  type SessionPullRequestView,
  type SessionStatus,
} from '@lody/shared';
import {
  useBotProfileForSession,
  useWorkspaceBotById,
  useWorkspaceBotsCatalog,
  useWorkspaceBotWorkItemActions,
  useWorkspaceBotWorkItems,
} from '@/hooks/use-workspace-bots-catalog';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FolderOpen,
  GitBranch,
  Laptop,
  Play,
  Sparkles,
  Users,
} from 'lucide-react';
import { memo, useCallback, useMemo, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { lodyPresenceNowMsAtom, lodyPresenceStatesAtom } from '@/atoms/presence';
import { sessionSendStatesAtom } from '@/atoms/session-send-status';
import { allSessionsIncludingArchivedAtom } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom, type SessionDocDraft } from '@/atoms/runtime';
import { SessionRowStatusIndicator } from '@/components/sidebar-row-shared';
import { buildChildSessionsByParent } from '@/components/sessions/session-list-rows';
import { useMySessionScope, useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useVisibleLocalProjectsFromMachineIndex } from '@/hooks/use-visible-local-projects';
import { currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { useStableNow } from '@/hooks/use-stable-now';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useSessionDoc } from '@/hooks/use-session-doc';
import {
  buildBotTaskBoard,
  BOT_TASK_BOARD_BUCKETS,
  type BotTaskBoard as BotTaskBoardData,
  type BotTaskBoardBucket,
  type BotTaskBoardRow,
  type BotTaskBoardSessionMember,
} from './bot-task-board-model';
import { BotTaskBoardPrStack } from './bot-task-board-pr-stack';

const WARNING_RING = `color-mix(in oklab, transparent, ${colors.warning} 22%)`;
const SUCCESS_FILM = `color-mix(in oklab, transparent, ${colors.success} 14%)`;
const CARD_HOVER = `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.label} 2.5%)`;
const WIDE = '@container board (min-width: 560px)';

const pulse = stylex.keyframes({
  '0%, 100%': { opacity: 1 },
  '50%': { opacity: 0.35 },
});

const styles = stylex.create({
  column: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
    height: '100%',
    overflowY: 'auto',
    paddingBlock: space[3],
    paddingInline: space[3],
    backgroundColor: colors.secondaryBackground,
    containerType: 'inline-size',
    containerName: 'board',
  },
  title: {
    margin: 0,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    color: colors.label,
  },
  summaryStrip: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[3],
    paddingInline: 2,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  summaryItem: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontVariantNumeric: 'tabular-nums',
  },
  summaryDot: {
    width: 7,
    height: 7,
    borderRadius: radius.full,
    flexShrink: 0,
  },
  dotWarning: { backgroundColor: colors.warning },
  dotAccent: { backgroundColor: colors.accent },
  dotSuccess: { backgroundColor: colors.success },
  dotMuted: { backgroundColor: colors.tertiaryLabel },
  section: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  headingRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minHeight: 24,
    paddingInline: 2,
  },
  heading: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
    textAlign: 'start',
  },
  headingToggle: {
    cursor: 'pointer',
    color: { default: colors.secondaryLabel, ':hover': colors.label },
  },
  headingCount: {
    fontWeight: 500,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  headingChevron: { flexShrink: 0, color: colors.tertiaryLabel },
  cardStack: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  emptyState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[8],
    paddingInline: space[4],
    textAlign: 'center',
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  emptyTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
  },
  emptyBody: { margin: 0, maxWidth: '22rem' },

  card: {
    position: 'relative',
    boxSizing: 'border-box',
    display: 'grid',
    columnGap: 10,
    rowGap: 4,
    alignItems: 'start',
    minWidth: 0,
    paddingBlock: 10,
    paddingInline: 12,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.label,
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
    gridTemplateColumns: {
      default: '16px minmax(0, 1fr) auto',
      [WIDE]: '16px minmax(0, 1fr) auto auto',
    },
    gridTemplateAreas: {
      default: '"mark title time" ". status status" ". foot foot"',
      [WIDE]: '"mark title foot time" ". status foot time"',
    },
  },
  cardOpenable: {
    cursor: 'pointer',
    backgroundColor: { default: colors.elevatedBackground, ':hover': CARD_HOVER },
  },
  cardNeedsYou: {
    boxShadow: `0 0 0 1px ${WARNING_RING}, ${shadow.card}`,
  },
  cardAccepted: {
    backgroundColor: 'transparent',
    boxShadow: 'none',
  },
  markCell: {
    gridArea: 'mark',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 16,
    height: text.subheadlineLeading,
  },
  titleCell: {
    gridArea: 'title',
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  taskNumber: {
    flexShrink: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
  },
  titleButton: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
    textAlign: 'start',
    cursor: 'pointer',
    '::after': {
      content: '""',
      position: 'absolute',
      inset: 0,
      borderRadius: radius.large,
    },
  },
  titleStatic: {
    cursor: 'default',
    '::after': { content: 'none' },
  },
  titleAccepted: {
    color: colors.secondaryLabel,
  },
  timeCell: {
    gridArea: 'time',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: text.subheadlineLeading,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
    whiteSpace: 'nowrap',
  },
  openHint: {
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  statusCell: {
    gridArea: 'status',
    display: 'flex',
    alignItems: 'flex-start',
    gap: 6,
    minWidth: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  statusIcon: {
    flexShrink: 0,
    marginTop: 2,
  },
  statusText: {
    minWidth: 0,
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
    overflow: 'hidden',
    overflowWrap: 'anywhere',
  },
  statusNeedsYou: { color: colors.label },
  iconWarning: { color: colors.warning },
  iconSuccess: { color: colors.success },
  iconAccent: { color: colors.accent },
  iconMuted: { color: colors.tertiaryLabel },
  liveDot: {
    width: 6,
    height: 6,
    marginTop: 5,
    marginInline: 2,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    animationName: pulse,
    animationDuration: '1.6s',
    animationIterationCount: 'infinite',
    animationTimingFunction: 'ease-in-out',
    '@media (prefers-reduced-motion: reduce)': { animationName: 'none' },
  },
  footCell: {
    gridArea: 'foot',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: { default: 'space-between', [WIDE]: 'flex-end' },
    gap: space[2],
    minWidth: 0,
    paddingTop: { default: 4, [WIDE]: 0 },
    alignSelf: { default: 'auto', [WIDE]: 'center' },
  },
  footEmpty: {
    display: { default: 'none', [WIDE]: 'flex' },
  },
  signals: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  actions: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  raise: {
    position: 'relative',
    zIndex: 1,
  },
  signal: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    minWidth: 0,
    height: 22,
    paddingInline: 7,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.wellBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
  signalLink: {
    position: 'relative',
    zIndex: 1,
    textDecoration: 'none',
    cursor: 'pointer',
    backgroundColor: { default: colors.wellBackground, ':hover': colors.hoverFill },
  },
  originLabel: {
    maxWidth: '12rem',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  branchName: {
    maxWidth: '12rem',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: '11px',
  },
  diffAdd: { color: themeColors.githubAddition, fontVariantNumeric: 'tabular-nums' },
  diffDel: { color: themeColors.githubDeletion, fontVariantNumeric: 'tabular-nums' },
  memberChip: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    maxWidth: '14rem',
    height: 22,
    paddingInlineStart: 5,
    paddingInlineEnd: 8,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: { default: colors.wellBackground, ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    textDecoration: 'none',
  },
  memberMark: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 14,
    height: 14,
    flexShrink: 0,
  },
  memberRole: { fontWeight: 600, color: colors.label, flexShrink: 0 },
  memberTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  acceptedMark: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 16,
    height: 16,
    borderRadius: radius.full,
    backgroundColor: SUCCESS_FILM,
    color: colors.success,
  },
});

const BUCKET_LABELS: Record<BotTaskBoardBucket, [key: string, fallback: string]> = {
  needsYou: ['bot.board.needsYou', 'Needs you'],
  working: ['bot.board.working', 'In progress'],
  review: ['bot.board.review', 'To review'],
  accepted: ['bot.board.accepted', 'Accepted'],
};

const DEFAULT_COLLAPSED_BUCKETS: Record<BotTaskBoardBucket, boolean> = {
  needsYou: false,
  working: false,
  review: false,
  accepted: true,
};

const EMPTY_SESSION_ID = '' as SessionId;

/** `T3` for a coordinator task; manual conversations have no number. */
export const formatTaskNumber = (taskNumber: number | null): string | null =>
  taskNumber === null ? null : `T${taskNumber}`;

/**
 * Accepting records the time on each member conversation's metadata, then
 * archives the conversations: an accepted work item is finished, so its
 * conversations and worktrees are released like any archived conversation.
 */
export function useAcceptBotTasks(): (sessionIds: readonly string[]) => void {
  const { updateSessionMetadata, archiveSession } = useSessionActions();
  const { t } = useTranslation();
  return useCallback(
    (sessionIds) => {
      const acceptedAt = getServerNow();
      const uniqueIds = [...new Set(sessionIds.filter(Boolean))];
      if (uniqueIds.length === 0) return;
      void Promise.all(
        uniqueIds.map(async (id) => {
          await updateSessionMetadata(id as SessionId, { botTaskAcceptedAt: acceptedAt });
          await archiveSession(id as SessionId);
        })
      ).catch(() => {
        toast.error(t('bot.board.acceptFailed', 'Could not accept the task'));
      });
    },
    [archiveSession, t, updateSessionMetadata]
  );
}

/**
 * A standalone task (no member conversation) is finished on the coordinator's
 * own work-item row, so marking it done is a local write the coordinator reads
 * in its next project delta, never a message that wakes it.
 */
export function useCompleteStandaloneWorkItem(
  coordinatorSessionId: string | null
): (workItemId: string) => void {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { t } = useTranslation();
  const { currentUserId } = useMySessionScope();
  const bot = useWorkspaceBotById(coordinatorSessionId);
  const isOwner = Boolean(bot && canManageWorkspaceBot(bot, currentUserId));
  const botWorkItems = useWorkspaceBotWorkItems(isOwner ? bot?.id : null);
  const { upsert: upsertBotWorkItem } = useWorkspaceBotWorkItemActions();
  return useCallback(
    (workItemId) => {
      if (!runtime || !coordinatorSessionId) return;
      const doneAt = getServerNow();
      const flockItem = isOwner && bot ? botWorkItems[workItemId] : undefined;
      if (isOwner && bot && flockItem) {
        void upsertBotWorkItem(bot.id, {
          ...flockItem,
          stage: 'done',
          acceptedAt: doneAt,
          updatedAt: doneAt,
        }).catch(() => {
          toast.error(t('bot.board.acceptFailed', 'Could not accept the task'));
        });
        return;
      }
      void runtime.sendResources
        .withSessionStore(coordinatorSessionId as SessionId, (store) => {
          store.setState((draft: SessionDocDraft) => {
            const item = draft.workItems?.[workItemId];
            if (!item) return;
            item.stage = 'done';
            item.acceptedAt = doneAt;
            item.updatedAt = doneAt;
          });
        })
        .catch(() => {
          toast.error(t('bot.board.acceptFailed', 'Could not accept the task'));
        });
    },
    [bot, botWorkItems, coordinatorSessionId, isOwner, runtime, t, upsertBotWorkItem]
  );
}

function useBotTaskBoardDataInternal(
  coordinatorSessionId: string | null,
  includeArchived: boolean
): BotTaskBoardData {
  const { allActiveSessions } = useVisibleSessionMetas();
  const { currentUserId } = useMySessionScope();
  const visibleMachineIndex = useVisibleMachineMetas({ includeMachineFlock: false });
  const { projects: visibleLocalProjects } =
    useVisibleLocalProjectsFromMachineIndex(visibleMachineIndex);
  const presenceStates = useAtomValue(lodyPresenceStatesAtom);
  const presenceNowMs = useAtomValue(lodyPresenceNowMsAtom);
  const sendStates = useAtomValue(sessionSendStatesAtom);
  const allSessionsIncludingArchived = useAtomValue(allSessionsIncludingArchivedAtom);

  const machineNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const [machineId, meta] of visibleMachineIndex.machines) {
      const name = meta.name?.trim();
      if (name) map.set(machineId, name);
    }
    return map;
  }, [visibleMachineIndex.machines]);

  const localProjectNamesByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const [key, entry] of visibleLocalProjects) {
      const name = entry.project.name?.trim();
      if (name) map.set(key, name);
    }
    return map;
  }, [visibleLocalProjects]);

  const { primaryBot } = useWorkspaceBotsCatalog();
  const resolvedCoordinatorSessionId = useMemo(
    () => coordinatorSessionId ?? primaryBot?.activeSessionId ?? null,
    [coordinatorSessionId, primaryBot?.activeSessionId]
  );
  const resolvedCoordinatorMeta = useMemo(
    () =>
      resolvedCoordinatorSessionId
        ? (allActiveSessions.find((s) => s.id === resolvedCoordinatorSessionId) ??
          allSessionsIncludingArchived.find((s) => s.id === resolvedCoordinatorSessionId) ??
          null)
        : null,
    [allActiveSessions, allSessionsIncludingArchived, resolvedCoordinatorSessionId]
  );
  const owningBot = useWorkspaceBotById(
    readSessionBotId(resolvedCoordinatorMeta) ?? resolvedCoordinatorSessionId
  );
  const isOwnerOfBot = Boolean(owningBot && canManageWorkspaceBot(owningBot, currentUserId));
  const flockWorkItems = useWorkspaceBotWorkItems(isOwnerOfBot ? owningBot?.id : null);

  const { doc: coordinatorDoc } = useSessionDoc(
    (resolvedCoordinatorSessionId as SessionId | null) ?? EMPTY_SESSION_ID,
    {
      enabled: Boolean(resolvedCoordinatorSessionId),
      syncEnabled: false,
    }
  );
  const effectiveWorkItems = useMemo(() => {
    const hasFlock = Object.keys(flockWorkItems).length > 0;
    const sessionItems = resolvedCoordinatorSessionId ? coordinatorDoc.workItems : undefined;
    if (!hasFlock) return sessionItems;
    if (!sessionItems || Object.keys(sessionItems).length === 0) return flockWorkItems;
    return { ...sessionItems, ...flockWorkItems };
  }, [coordinatorDoc.workItems, flockWorkItems, resolvedCoordinatorSessionId]);

  const liveStatuses = useMemo(() => {
    const map = new Map<string, SessionStatus>();
    const bestUpdatedAt = new Map<string, number>();
    for (const entry of Object.values(presenceStates)) {
      if (entry.kind !== 'session' || presenceNowMs - entry.updatedAt > LODY_PRESENCE_TTL_MS) {
        continue;
      }
      const prev = bestUpdatedAt.get(entry.sessionId);
      if (prev === undefined || entry.updatedAt > prev) {
        bestUpdatedAt.set(entry.sessionId, entry.updatedAt);
        map.set(entry.sessionId, entry.status);
      }
    }
    return map;
  }, [presenceNowMs, presenceStates]);

  const acceptedChildSessions = useMemo(
    () =>
      allSessionsIncludingArchived.filter(
        (session) =>
          session.isArchived === true &&
          (includeArchived || typeof session.botTaskAcceptedAt === 'number')
      ),
    [allSessionsIncludingArchived, includeArchived]
  );

  const boardSessions = useMemo(
    () =>
      acceptedChildSessions.length === 0
        ? allActiveSessions
        : [...allActiveSessions, ...acceptedChildSessions],
    [acceptedChildSessions, allActiveSessions]
  );

  const childSessionsByParent = useMemo(
    () => buildChildSessionsByParent(boardSessions),
    [boardSessions]
  );

  return useMemo(
    () =>
      buildBotTaskBoard({
        sessions: boardSessions,
        childSessionsByParent,
        coordinatorSessionId: resolvedCoordinatorSessionId,
        botId: isOwnerOfBot ? (owningBot?.id ?? null) : null,
        currentUserId,
        liveSessionStatuses: liveStatuses,
        sendStates,
        workItems: effectiveWorkItems,
        numberingSessions: allSessionsIncludingArchived,
        includeArchived,
        machineNamesById,
        localProjectNamesByKey,
      }),
    [
      allSessionsIncludingArchived,
      boardSessions,
      childSessionsByParent,
      currentUserId,
      effectiveWorkItems,
      includeArchived,
      isOwnerOfBot,
      liveStatuses,
      localProjectNamesByKey,
      machineNamesById,
      owningBot?.id,
      resolvedCoordinatorSessionId,
      sendStates,
    ]
  );
}

/** Board rows for the workspace Bot, including accepted tasks so the Accepted section can list them. */
export function useBotTaskBoardData(coordinatorSessionId: string | null): BotTaskBoardData {
  return useBotTaskBoardDataInternal(coordinatorSessionId, false);
}

/**
 * Every task this Bot opened, keyed by both `workItemId` and each member
 * `sessionId` (including accepted/archived ones), so conversation chips and
 * action cards share the board's exact numbers, titles, and states.
 */
export function useBotTasksData(
  coordinatorSessionId: string | null
): ReadonlyMap<string, BotTaskBoardRow> {
  const board = useBotTaskBoardDataInternal(coordinatorSessionId, true);
  return useMemo(() => {
    const tasks = new Map<string, BotTaskBoardRow>();
    for (const bucket of BOT_TASK_BOARD_BUCKETS) {
      for (const row of board[bucket]) {
        tasks.set(row.workItemId, row);
        for (const member of row.members) {
          tasks.set(member.session.id, row);
        }
      }
    }
    return tasks;
  }, [board]);
}

/** Right-side Task Card board for the workspace Bot. */
export function BotTaskBoard({
  coordinatorSessionId,
  onOpenSession,
  onOpenPr,
  onSendCoordinatorPrompt,
  onPrefillCoordinatorPrompt,
  hideTitle = false,
}: {
  coordinatorSessionId: string | null;
  onOpenSession?: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  onSendCoordinatorPrompt?: (prompt: string) => void;
  onPrefillCoordinatorPrompt?: (prompt: string) => void;
  hideTitle?: boolean;
}) {
  const router = useRouter();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const { allActiveSessions } = useVisibleSessionMetas();
  const { primaryBot } = useWorkspaceBotsCatalog();
  const botSession = useMemo(
    () =>
      (coordinatorSessionId
        ? allActiveSessions.find((session) => session.id === coordinatorSessionId)
        : null) ??
      (primaryBot
        ? (allActiveSessions.find((session) => session.id === primaryBot.activeSessionId) ?? null)
        : null),
    [allActiveSessions, coordinatorSessionId, primaryBot]
  );
  const botProfile = useBotProfileForSession(botSession, coordinatorSessionId);
  const botDisplayName = botProfile?.name ?? primaryBot?.name ?? DEFAULT_BOT_NAME;
  const board = useBotTaskBoardData(coordinatorSessionId);
  const acceptTasks = useAcceptBotTasks();
  const completeStandalone = useCompleteStandaloneWorkItem(coordinatorSessionId);

  const handleOpen = useCallback(
    (sessionId: string) => {
      if (onOpenSession) {
        onOpenSession(sessionId);
        return;
      }
      if (!workspaceSlug) return;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId },
      });
    },
    [onOpenSession, router, workspaceSlug]
  );

  const getSessionHref = useCallback(
    (sessionId: string) =>
      router.buildLocation({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug ?? '', sessionId },
      }).href,
    [router, workspaceSlug]
  );

  return (
    <BotTaskBoardView
      board={board}
      botName={botDisplayName}
      getSessionHref={getSessionHref}
      onOpenSession={handleOpen}
      onOpenPr={onOpenPr}
      onAcceptTasks={acceptTasks}
      onCompleteStandalone={coordinatorSessionId ? completeStandalone : undefined}
      onSendCoordinatorPrompt={onSendCoordinatorPrompt}
      onPrefillCoordinatorPrompt={onPrefillCoordinatorPrompt}
      hideTitle={hideTitle}
    />
  );
}

/** Pure presentation of the Task Card board — also mounted by Storybook. */
export function BotTaskBoardView({
  board,
  botName = DEFAULT_BOT_NAME,
  getSessionHref,
  onOpenSession,
  onOpenPr,
  onAcceptTasks,
  onCompleteStandalone,
  onSendCoordinatorPrompt,
  onPrefillCoordinatorPrompt,
  hideTitle = false,
}: {
  board: BotTaskBoardData;
  botName?: string;
  getSessionHref: (sessionId: string) => string;
  onOpenSession: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  /** Marks finished tasks as reviewed; omitted where accepting is not offered. */
  onAcceptTasks?: (sessionIds: readonly string[]) => void;
  /** Marks a standalone task (no conversation) done on the coordinator's work-item row. */
  onCompleteStandalone?: (workItemId: string) => void;
  onSendCoordinatorPrompt?: (prompt: string) => void;
  onPrefillCoordinatorPrompt?: (prompt: string) => void;
  hideTitle?: boolean;
}) {
  const { t } = useTranslation();
  const [collapsedByBucket, setCollapsedByBucket] =
    useState<Record<BotTaskBoardBucket, boolean>>(DEFAULT_COLLAPSED_BUCKETS);
  const toggleBucket = useCallback((bucket: BotTaskBoardBucket) => {
    setCollapsedByBucket((current) => ({ ...current, [bucket]: !current[bucket] }));
  }, []);

  const totalCount =
    board.needsYou.length + board.working.length + board.review.length + board.accepted.length;

  return (
    <aside {...stylex.props(styles.column)} data-testid="bot-task-board">
      {hideTitle ? null : (
        <h2 {...stylex.props(styles.title)}>{t('bot.board.taskCardsTitle', 'Task cards')}</h2>
      )}

      {totalCount === 0 ? (
        <div {...stylex.props(styles.emptyState)}>
          <p {...stylex.props(styles.emptyTitle)}>{t('bot.board.emptyTitle', 'No tasks yet')}</p>
          <p {...stylex.props(styles.emptyBody)}>
            {t(
              'bot.board.emptyBody',
              'Tell {{name}} what you want done. Every conversation it starts shows up here with its progress.',
              { name: botName }
            )}
          </p>
        </div>
      ) : (
        <div {...stylex.props(styles.summaryStrip)} aria-hidden="true">
          {BOT_TASK_BOARD_BUCKETS.map((bucket) => {
            const count = board[bucket].length;
            if (count === 0) return null;
            const [key, fallback] = BUCKET_LABELS[bucket];
            return (
              <span key={bucket} {...stylex.props(styles.summaryItem)}>
                <span {...stylex.props(styles.summaryDot, BUCKET_DOT[bucket])} />
                {t(key, fallback)} {count}
              </span>
            );
          })}
        </div>
      )}

      {BOT_TASK_BOARD_BUCKETS.map((bucket) => {
        const rows = board[bucket];
        if (rows.length === 0) return null;
        const [key, fallback] = BUCKET_LABELS[bucket];
        const collapsible = bucket === 'accepted';
        const collapsed = collapsible && collapsedByBucket[bucket];
        const Chevron = collapsed ? ChevronRight : ChevronDown;
        const acceptableSessionIds = rows.flatMap((row) =>
          row.members.map((member) => member.session.id)
        );
        const headingContent = (
          <>
            {collapsible ? (
              <Chevron size={13} aria-hidden="true" {...stylex.props(styles.headingChevron)} />
            ) : null}
            <span>{t(key, fallback)}</span>
            <span {...stylex.props(styles.headingCount)}>{rows.length}</span>
          </>
        );
        return (
          <section
            key={bucket}
            {...stylex.props(styles.section)}
            data-bot-task-board-bucket={bucket}
          >
            <div {...stylex.props(styles.headingRow)}>
              <h3 {...stylex.props(styles.heading)}>
                {collapsible ? (
                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    data-bot-task-board-bucket-toggle={bucket}
                    onClick={() => toggleBucket(bucket)}
                    {...stylex.props(styles.heading, styles.headingToggle)}
                  >
                    {headingContent}
                  </button>
                ) : (
                  headingContent
                )}
              </h3>
              {bucket === 'review' && onAcceptTasks && acceptableSessionIds.length > 1 ? (
                <Button
                  size="mini"
                  variant="ghost"
                  onClick={() => onAcceptTasks(acceptableSessionIds)}
                >
                  {t('bot.board.acceptAll', 'Accept all')}
                </Button>
              ) : null}
            </div>
            {collapsed ? null : (
              <div {...stylex.props(styles.cardStack)}>
                {rows.map((row) => (
                  <ProjectTaskCard
                    key={row.workItemId}
                    row={row}
                    getSessionHref={getSessionHref}
                    onOpenSession={onOpenSession}
                    onOpenPr={onOpenPr}
                    onAcceptTasks={onAcceptTasks}
                    onCompleteStandalone={onCompleteStandalone}
                    onSendCoordinatorPrompt={onSendCoordinatorPrompt}
                    onPrefillCoordinatorPrompt={onPrefillCoordinatorPrompt}
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </aside>
  );
}

const BUCKET_DOT: Record<BotTaskBoardBucket, stylex.StyleXStyles> = {
  needsYou: styles.dotWarning,
  working: styles.dotAccent,
  review: styles.dotSuccess,
  accepted: styles.dotMuted,
};

/**
 * One line on what the task is waiting for, so a glance at the board answers
 * "where is this?" without opening the conversation.
 */
function useTaskStatusLine(row: BotTaskBoardRow): string {
  const { t } = useTranslation();
  const detail = row.pendingAction?.trim() || row.progressNote?.trim() || row.summary?.trim();
  switch (row.bucket) {
    case 'needsYou':
      if (row.pendingAction?.trim()) return row.pendingAction.trim();
      if (row.isWaitingPermission) {
        return t('bot.board.statusPermission', 'Waiting for you to approve a request');
      }
      if (row.stage === 'proposed') {
        return t('bot.board.statusProposed', 'Proposed — confirm to start');
      }
      return detail || t('bot.board.statusNeedsDecision', 'Waiting for your decision');
    case 'working':
      return (
        row.progressNote?.trim() ||
        row.summary?.trim() ||
        t('bot.board.statusWorking', 'Working on it…')
      );
    case 'review':
      return (
        row.progressNote?.trim() ||
        row.summary?.trim() ||
        t('bot.board.statusReview', 'Done — ready for your review')
      );
    case 'accepted':
      return row.summary?.trim() || t('bot.board.statusAccepted', 'Accepted');
  }
}

const ProjectTaskCard = memo(function ProjectTaskCard({
  row,
  getSessionHref,
  onOpenSession,
  onOpenPr,
  onAcceptTasks,
  onCompleteStandalone,
  onSendCoordinatorPrompt,
  onPrefillCoordinatorPrompt,
}: {
  row: BotTaskBoardRow;
  getSessionHref: (sessionId: string) => string;
  onOpenSession: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  onAcceptTasks?: (sessionIds: readonly string[]) => void;
  onCompleteStandalone?: (workItemId: string) => void;
  onSendCoordinatorPrompt?: (prompt: string) => void;
  onPrefillCoordinatorPrompt?: (prompt: string) => void;
}) {
  const { t } = useTranslation();
  const now = useStableNow();

  const title =
    row.workItemTitle?.trim() ||
    row.session?.title?.trim() ||
    t('sessions.untitled', 'Untitled task');
  const taskTag = formatTaskNumber(row.taskNumber);
  const taskLabel = taskTag ? `${taskTag} ${title}` : title;
  const relativeTime =
    row.latestMessageAt > 0 ? formatCompactRelativeTime(row.latestMessageAt, now) : null;
  const statusLine = useTaskStatusLine(row);

  const isProposed = row.stage === 'proposed';
  const primarySessionId =
    row.session?.id ?? row.members[0]?.session.id ?? row.contextSessionId ?? null;
  const taskRefLabel = `${taskLabel} [workItemId=${row.workItemId}]`;
  const primaryMember =
    row.members.find((member) => member.session.id === primarySessionId) ?? null;
  const branchName = primaryMember?.session.branchName?.trim() || null;
  const diff = primaryMember?.session.diffStats?.allChange ?? null;
  const hasDiff = Boolean(diff && diff.add + diff.del > 0);

  const handleConfirmStart = () => {
    onSendCoordinatorPrompt?.(
      t('bot.board.confirmStartPrompt', 'Confirm and start {{task}}.', {
        task: taskRefLabel,
      })
    );
  };

  const handleAdjust = () => {
    onPrefillCoordinatorPrompt?.(
      t('bot.board.adjustPromptPrefix', 'About {{task}}: ', {
        task: taskRefLabel,
      })
    );
  };

  const statusGlyph =
    row.bucket === 'needsYou' ? (
      <AlertCircle
        size={12}
        aria-hidden="true"
        {...stylex.props(styles.statusIcon, styles.iconWarning)}
      />
    ) : row.bucket === 'working' ? (
      <span {...stylex.props(styles.liveDot)} aria-hidden="true" />
    ) : row.bucket === 'review' ? (
      <CheckCircle2
        size={12}
        aria-hidden="true"
        {...stylex.props(styles.statusIcon, styles.iconSuccess)}
      />
    ) : null;

  const actions = (
    <>
      {isProposed && onSendCoordinatorPrompt ? (
        <>
          {onPrefillCoordinatorPrompt ? (
            <Button size="mini" variant="ghost" onClick={handleAdjust}>
              {t('bot.board.adjustTask', 'Adjust')}
            </Button>
          ) : null}
          <Button size="mini" variant="primary" onClick={handleConfirmStart}>
            <Play size={10} aria-hidden="true" />
            {t('bot.board.confirmStart', 'Confirm & start')}
          </Button>
        </>
      ) : null}
      {!isProposed && row.bucket === 'review' ? (
        row.members.length > 0 && onAcceptTasks ? (
          <Button
            size="mini"
            variant="secondary"
            onClick={() => onAcceptTasks(row.members.map((member) => member.session.id))}
          >
            <Check size={11} aria-hidden="true" />
            {t('bot.board.accept', 'Accept')}
          </Button>
        ) : row.isStandalone && onCompleteStandalone ? (
          <Button
            size="mini"
            variant="secondary"
            onClick={() => onCompleteStandalone(row.workItemId)}
          >
            <Check size={11} aria-hidden="true" />
            {t('bot.board.markDone', 'Done')}
          </Button>
        ) : null
      ) : null}
    </>
  );

  const origin = row.origin ?? null;
  const originTooltip = origin?.detail ? `${origin.label} · ${origin.detail}` : origin?.label;

  const hasSignals =
    Boolean(origin) ||
    row.pullRequests.length > 0 ||
    row.members.length > 1 ||
    row.externalRefs.length > 0 ||
    row.collaborationMode === 'direct' ||
    Boolean(branchName) ||
    hasDiff;
  const hasActions =
    (isProposed && Boolean(onSendCoordinatorPrompt)) ||
    (!isProposed &&
      row.bucket === 'review' &&
      ((row.members.length > 0 && Boolean(onAcceptTasks)) ||
        (row.isStandalone && Boolean(onCompleteStandalone))));

  return (
    <article
      data-project-task-card={row.workItemId}
      data-bot-task-board-session-id={primarySessionId ?? undefined}
      {...stylex.props(
        styles.card,
        primarySessionId !== null && styles.cardOpenable,
        row.bucket === 'needsYou' && styles.cardNeedsYou,
        row.bucket === 'accepted' && styles.cardAccepted
      )}
    >
      <span {...stylex.props(styles.markCell)}>
        {row.bucket === 'accepted' ? (
          <span {...stylex.props(styles.acceptedMark)}>
            <Check size={10} aria-hidden="true" />
          </span>
        ) : row.isStandalone ? (
          row.bucket === 'needsYou' ? (
            <Sparkles size={13} aria-hidden="true" {...stylex.props(styles.iconWarning)} />
          ) : (
            <Check size={13} aria-hidden="true" {...stylex.props(styles.iconAccent)} />
          )
        ) : (
          <SessionRowStatusIndicator
            isWorking={row.isWorking}
            isWaitingPermission={row.isWaitingPermission}
            hasUnreadMessages={row.hasUnreadMessages}
            sendState={row.sendState}
          />
        )}
      </span>

      <div {...stylex.props(styles.titleCell)}>
        {taskTag ? <span {...stylex.props(styles.taskNumber)}>{taskTag}</span> : null}
        <button
          type="button"
          title={title}
          tabIndex={primarySessionId ? 0 : -1}
          onClick={() => {
            if (primarySessionId) onOpenSession(primarySessionId);
          }}
          {...stylex.props(
            styles.titleButton,
            !primarySessionId && styles.titleStatic,
            row.bucket === 'accepted' && styles.titleAccepted
          )}
        >
          {title}
        </button>
      </div>

      <span {...stylex.props(styles.timeCell)}>
        {relativeTime}
        {primarySessionId ? (
          <ChevronRight size={13} aria-hidden="true" {...stylex.props(styles.openHint)} />
        ) : null}
      </span>

      <div
        {...stylex.props(styles.statusCell, row.bucket === 'needsYou' && styles.statusNeedsYou)}
        title={statusLine}
      >
        {statusGlyph}
        <span {...stylex.props(styles.statusText)}>{statusLine}</span>
      </div>

      <div {...stylex.props(styles.footCell, !hasSignals && !hasActions && styles.footEmpty)}>
        {hasSignals ? (
          <div {...stylex.props(styles.signals)}>
            {origin ? (
              <span
                {...stylex.props(styles.signal)}
                title={originTooltip ?? undefined}
                data-bot-task-origin={origin.kind}
              >
                {origin.kind === 'local' ? (
                  <FolderOpen size={11} aria-hidden="true" />
                ) : origin.kind === 'machine' ? (
                  <Laptop size={11} aria-hidden="true" />
                ) : (
                  <GitBranch size={11} aria-hidden="true" />
                )}
                <span {...stylex.props(styles.originLabel)}>{origin.label}</span>
              </span>
            ) : null}
            {row.pullRequests.length > 0 ? (
              <span {...stylex.props(styles.raise)}>
                <BotTaskBoardPrStack row={row} onOpenPr={onOpenPr} />
              </span>
            ) : null}
            {row.members.length > 1
              ? row.members.map((member) => (
                  <BotTaskBoardMemberChip
                    key={member.session.id}
                    member={member}
                    href={getSessionHref(member.session.id)}
                    onOpen={onOpenSession}
                  />
                ))
              : null}
            {branchName || hasDiff ? (
              <span {...stylex.props(styles.signal)} title={branchName ?? undefined}>
                {branchName ? (
                  <>
                    <GitBranch size={11} aria-hidden="true" />
                    <span {...stylex.props(styles.branchName)}>{branchName}</span>
                  </>
                ) : null}
                {hasDiff && diff ? (
                  <>
                    <span {...stylex.props(styles.diffAdd)}>+{diff.add}</span>
                    <span {...stylex.props(styles.diffDel)}>−{diff.del}</span>
                  </>
                ) : null}
              </span>
            ) : null}
            {row.collaborationMode === 'direct' ? (
              <span {...stylex.props(styles.signal)}>
                <Users size={11} aria-hidden="true" />
                {t('bot.board.directMode', 'Direct')}
              </span>
            ) : null}
            {row.externalRefs.slice(0, 2).map((ref) => (
              <a
                key={ref.uri}
                href={ref.uri}
                target="_blank"
                rel="noreferrer"
                title={`${ref.kind}: ${ref.label ?? ref.uri}`}
                onClick={(event) => event.stopPropagation()}
                {...stylex.props(styles.signal, styles.signalLink)}
              >
                <span>{ref.label ?? ref.kind}</span>
                <ExternalLink size={10} aria-hidden="true" />
              </a>
            ))}
          </div>
        ) : null}
        {hasActions ? <div {...stylex.props(styles.actions)}>{actions}</div> : null}
      </div>
    </article>
  );
});

const BotTaskBoardMemberChip = memo(function BotTaskBoardMemberChip({
  member,
  href,
  onOpen,
}: {
  member: BotTaskBoardSessionMember;
  href: string;
  onOpen: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    onOpen(member.session.id);
  };
  const title = member.session.title?.trim() || t('sessions.untitled', 'Untitled session');
  return (
    <a
      href={href}
      onClick={handleClick}
      title={title}
      data-bot-task-board-member-id={member.session.id}
      {...stylex.props(styles.memberChip)}
    >
      <span {...stylex.props(styles.memberMark)}>
        <SessionRowStatusIndicator
          isWorking={member.isWorking}
          isWaitingPermission={member.isWaitingPermission}
          hasUnreadMessages={member.hasUnreadMessages}
          sendState={member.sendState}
        />
      </span>
      {member.role ? <span {...stylex.props(styles.memberRole)}>{member.role}</span> : null}
      <span {...stylex.props(styles.memberTitle)}>{title}</span>
    </a>
  );
});
