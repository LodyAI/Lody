import * as stylex from '@stylexjs/stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { Button } from '@lody/ui/button';
import { toast } from '@/lib/toast';
import {
  canManageWorkspaceBot,
  DEFAULT_BOT_NAME,
  findPrimaryWorkspaceBot,
  getServerNow,
  readSessionBotId,
  resolveBotCollabRequestKind,
  toRequesterVisibleCollabStatus,
  type BotCollabRequestDoc,
  type SessionId,
  type SessionPullRequestView,
  type WorkspaceId,
} from '@lody/shared';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import {
  useBotProfileForSession,
  useWorkspaceBotById,
  useWorkspaceBotsCatalog,
  useWorkspaceBotWorkItemActions,
  useWorkspaceBotWorkItems,
} from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import {
  BotCollabStatusBadge,
  formatCollabOutcomeCopy,
  isOwnPrimaryBotSession,
  sendBotCollabRequestAction,
  useBotCollabDismissed,
  useCancelBotCollabRequest,
  type RequesterVisibleCollabStatus,
} from './bot-collab-shared';
import { botSurface } from './bot-surface';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  ExternalLink,
  FolderOpen,
  GitBranch,
  History,
  Laptop,
  Play,
  Sparkles,
  Users,
} from 'lucide-react';
import { memo, useCallback, useMemo, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { sessionLiveStatusesAtom } from '@/atoms/presence';
import { sessionSendStatesAtom } from '@/atoms/session-send-status';
import { allSessionsIncludingArchivedAtom } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom, type SessionDocDraft } from '@/atoms/runtime';
import { SessionRowStatusIndicator } from '@/components/sidebar-row-shared';
import { buildChildSessionsByParent } from '@/components/sessions/session-list-rows';
import { useMySessionScope, useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useVisibleLocalProjectsFromMachineIndex } from '@/hooks/use-visible-local-projects';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { useStableNow } from '@/hooks/use-stable-now';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useSessionDoc } from '@/hooks/use-session-doc';
import {
  buildBotTaskBoard,
  BOT_TASK_BOARD_BUCKETS,
  formatTaskNumber,
  isSafeExternalUrl,
  type BotTaskBoard as BotTaskBoardData,
  type BotTaskBoardBucket,
  type BotTaskBoardRow,
  type BotTaskBoardSessionMember,
} from './bot-task-board-model';
import { BotTaskBoardPrStack } from './bot-task-board-pr-stack';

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
  headingActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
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
  collabHistoryHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    marginTop: space[1],
    paddingInline: 2,
  },
  collabHistoryLabel: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.tertiaryLabel,
  },
  collabCard: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: 10,
    paddingInline: space[3],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    minWidth: 0,
  },
  collabHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  collabTitleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
    flex: 1,
  },
  collabAvatar: {
    width: 20,
    height: 20,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.secondaryBackground,
    objectFit: 'contain',
  },
  collabAvatarCover: {
    objectFit: 'cover',
  },
  collabTitle: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  collabPrompt: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflowWrap: 'anywhere',
  },
  collabReplyPreview: {
    paddingBlock: 6,
    paddingInline: 8,
    borderRadius: radius.small,
    backgroundColor: colors.secondaryBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
    overflow: 'hidden',
    display: '-webkit-box',
    WebkitLineClamp: 3,
    WebkitBoxOrient: 'vertical',
    overflowWrap: 'anywhere',
  },
  collabFooter: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  collabTime: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  collabFooterActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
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
      if (isOwner && bot) {
        const flockItem = botWorkItems[workItemId];
        if (!flockItem) return;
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
  const liveStatuses = useAtomValue(sessionLiveStatusesAtom);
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
      enabled: Boolean(resolvedCoordinatorSessionId) && !isOwnerOfBot,
      syncEnabled: false,
    }
  );
  const effectiveWorkItems = isOwnerOfBot
    ? flockWorkItems
    : resolvedCoordinatorSessionId
      ? coordinatorDoc.workItems
      : undefined;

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

interface BotTaskBoardCollabItem {
  readonly request: BotCollabRequestDoc;
  readonly direction?: 'outgoing' | 'incoming';
  readonly targetOwnerName: string;
  readonly targetAvatarUrl: string | null;
  readonly visibleStatus: RequesterVisibleCollabStatus;
}

const MAX_BOARD_COLLAB_REQUESTS = 20;

const isActiveCollabStatus = (status: RequesterVisibleCollabStatus): boolean =>
  status === 'pending' || status === 'running';

const isIncomingPendingApprovalRequest = (item: BotTaskBoardCollabItem): boolean =>
  item.direction === 'incoming' &&
  item.visibleStatus === 'pending' &&
  resolveBotCollabRequestKind(item.request) !== 'notify';

function BotTaskBoardCollabSection({
  items,
  onCancelCollabRequest,
  onConfirmCollabItems,
  onJumpToCollabRequest,
}: {
  items: readonly BotTaskBoardCollabItem[];
  onCancelCollabRequest?: (request: BotCollabRequestDoc) => Promise<unknown> | void;
  onConfirmCollabItems?: (items: readonly BotTaskBoardCollabItem[]) => Promise<unknown> | void;
  onJumpToCollabRequest?: (requestId: string, item: BotTaskBoardCollabItem) => void;
}) {
  const { t } = useTranslation();
  const nowMs = useStableNow();
  const [cancellingCollabId, setCancellingCollabId] = useState<string | null>(null);
  const [confirmingIds, setConfirmingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [historyExpanded, setHistoryExpanded] = useState(false);

  const { activeItems, confirmableActiveItems, historyItems } = useMemo(() => {
    const active: BotTaskBoardCollabItem[] = [];
    const confirmableActive: BotTaskBoardCollabItem[] = [];
    const history: BotTaskBoardCollabItem[] = [];
    for (const item of items) {
      if (isActiveCollabStatus(item.visibleStatus)) {
        active.push(item);
        if (!isIncomingPendingApprovalRequest(item)) {
          confirmableActive.push(item);
        }
      } else {
        history.push(item);
      }
    }
    return {
      activeItems: active,
      confirmableActiveItems: confirmableActive,
      historyItems: history,
    };
  }, [items]);

  const runConfirm = useCallback(
    (batch: readonly BotTaskBoardCollabItem[]) => {
      if (!onConfirmCollabItems || batch.length === 0) return;
      const pendingBatch = batch.filter((item) => !confirmingIds.has(item.request.id));
      if (pendingBatch.length === 0) return;
      const ids = pendingBatch.map((item) => item.request.id);
      setConfirmingIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.add(id);
        return next;
      });
      Promise.resolve(onConfirmCollabItems(pendingBatch)).finally(() => {
        setConfirmingIds((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
      });
    },
    [confirmingIds, onConfirmCollabItems]
  );

  if (items.length === 0) return null;

  const isBatchConfirmingActive = confirmableActiveItems.some((item) =>
    confirmingIds.has(item.request.id)
  );
  const isBatchConfirmingHistory = historyItems.some((item) => confirmingIds.has(item.request.id));
  const HistoryChevron = historyExpanded ? ChevronDown : ChevronRight;
  const renderCollabCard = (item: BotTaskBoardCollabItem) => {
    const { request, targetOwnerName, targetAvatarUrl, visibleStatus } = item;
    const requestKind = resolveBotCollabRequestKind(request);
    const isNotify = requestKind === 'notify';
    const isIncoming = item.direction === 'incoming';
    const isActive = isActiveCollabStatus(visibleStatus);
    const isPendingApproval = isIncomingPendingApprovalRequest(item);
    const isSettledReceipt =
      visibleStatus === 'completed' || visibleStatus === 'rejected' || visibleStatus === 'failed';
    const canCancel = !isIncoming && visibleStatus === 'pending' && Boolean(onCancelCollabRequest);
    const canJump = Boolean(onJumpToCollabRequest && (!isIncoming || isSettledReceipt));
    const relTime = formatCompactRelativeTime(request.updatedAt || request.createdAt, nowMs);
    const isCancelling = cancellingCollabId === request.id;
    const isConfirming = confirmingIds.has(request.id);
    const replyText = request.status === 'completed' ? request.replyText : undefined;
    const outcomePreview = formatCollabOutcomeCopy({
      status: visibleStatus,
      kind: requestKind,
      isIncoming,
      targetName: targetOwnerName,
      replyText,
      rejectionReason: request.status === 'rejected' ? request.rejectionReason : undefined,
      errorText: request.status === 'failed' ? request.error : undefined,
      includeDefaults: false,
      t,
    });
    return (
      <div
        key={request.id}
        data-bot-task-board-collab-id={request.id}
        data-bot-task-board-collab-kind={requestKind}
        data-bot-task-board-collab-direction={isIncoming ? 'incoming' : 'outgoing'}
        data-bot-task-board-collab-status={visibleStatus}
        {...stylex.props(styles.collabCard)}
      >
        <div {...stylex.props(styles.collabHeader)}>
          <div {...stylex.props(styles.collabTitleGroup)}>
            <img
              src={targetAvatarUrl || coordinatorIdleAvatarUrl}
              alt=""
              width={20}
              height={20}
              draggable={false}
              {...stylex.props(
                styles.collabAvatar,
                Boolean(targetAvatarUrl) && styles.collabAvatarCover
              )}
            />
            <span {...stylex.props(styles.collabTitle)}>
              {isIncoming
                ? isNotify
                  ? t('bot.collab.incomingNotifyTitle', 'Message from {{name}}', {
                      name: targetOwnerName,
                    })
                  : t('bot.collab.incomingReceiptTitle', 'Request from {{name}}', {
                      name: targetOwnerName,
                    })
                : isNotify
                  ? t('bot.collab.notifyCardTitle', 'Message to {{name}}', {
                      name: targetOwnerName,
                    })
                  : t('bot.collab.cardTitle', 'Request to {{name}}', {
                      name: targetOwnerName,
                    })}
            </span>
          </div>
          <BotCollabStatusBadge
            status={visibleStatus}
            kind={requestKind}
            hasReply={Boolean(replyText)}
            isIncoming={isIncoming}
          />
        </div>

        <div {...stylex.props(styles.collabPrompt)}>{request.prompt}</div>

        {outcomePreview ? (
          <div {...stylex.props(styles.collabReplyPreview)}>{outcomePreview}</div>
        ) : null}

        <div {...stylex.props(styles.collabFooter)}>
          <span {...stylex.props(styles.collabTime)}>{relTime}</span>
          <div {...stylex.props(styles.collabFooterActions)}>
            {canCancel && onCancelCollabRequest ? (
              <Button
                size="mini"
                variant="ghost"
                disabled={isCancelling || isConfirming}
                onClick={() => {
                  setCancellingCollabId(request.id);
                  Promise.resolve(onCancelCollabRequest(request)).finally(() => {
                    setCancellingCollabId((prev) => (prev === request.id ? null : prev));
                  });
                }}
              >
                {t('bot.collab.cancelAction', 'Cancel')}
              </Button>
            ) : null}
            {canJump && onJumpToCollabRequest ? (
              <Button
                size="mini"
                variant="ghost"
                onClick={() => onJumpToCollabRequest(request.id, item)}
              >
                <CornerDownRight size={12} aria-hidden="true" />
                {t('bot.needsYouIsland.jumpToMessage', 'Jump to message')}
              </Button>
            ) : null}
            {onConfirmCollabItems ? (
              isPendingApproval ? (
                <Button
                  size="mini"
                  variant="ghost"
                  disabled={isConfirming}
                  data-bot-task-board-collab-dismiss={request.id}
                  onClick={() => runConfirm([item])}
                >
                  {t('bot.collab.hideAction', 'Hide')}
                </Button>
              ) : (
                <Button
                  size="mini"
                  variant={isActive ? 'secondary' : 'ghost'}
                  disabled={isConfirming || isCancelling}
                  data-bot-task-board-collab-confirm={request.id}
                  onClick={() => runConfirm([item])}
                >
                  <Check size={11} aria-hidden="true" />
                  {t('bot.collab.confirmAction', 'Confirm')}
                </Button>
              )
            ) : null}
          </div>
        </div>
      </div>
    );
  };

  return (
    <section {...stylex.props(styles.section)} data-bot-task-board-collab="">
      <div {...stylex.props(styles.headingRow)}>
        <h3 {...stylex.props(styles.heading)}>
          <span>{t('bot.collab.boardSectionTitle', 'Colleague messages')}</span>
          {activeItems.length > 0 ? (
            <span {...stylex.props(styles.headingCount)}>{activeItems.length}</span>
          ) : null}
        </h3>
        <div {...stylex.props(styles.headingActions)}>
          {onConfirmCollabItems && confirmableActiveItems.length > 1 ? (
            <Button
              size="mini"
              variant="ghost"
              disabled={isBatchConfirmingActive}
              data-bot-task-board-collab-confirm-all=""
              onClick={() => runConfirm(confirmableActiveItems)}
            >
              {t('bot.collab.confirmAllAction', 'Confirm all')}
            </Button>
          ) : null}
          {onConfirmCollabItems && activeItems.length === 0 && historyItems.length > 0 ? (
            <Button
              size="mini"
              variant="ghost"
              disabled={isBatchConfirmingHistory}
              data-bot-task-board-collab-clear-history=""
              onClick={() => {
                setHistoryExpanded(false);
                runConfirm(historyItems);
              }}
            >
              {t('bot.collab.clearHistoryAction', 'Clear')}
            </Button>
          ) : null}
          {historyItems.length > 0 ? (
            <Button
              size="mini"
              variant="ghost"
              aria-expanded={historyExpanded}
              data-bot-task-board-collab-history-toggle=""
              onClick={() => setHistoryExpanded((prev) => !prev)}
            >
              <History size={12} aria-hidden="true" />
              <span>{t('bot.collab.boardHistoryTitle', 'History')}</span>
              <span {...stylex.props(styles.headingCount)}>{historyItems.length}</span>
              <HistoryChevron size={12} aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>
      {activeItems.length > 0 ? (
        <div {...stylex.props(styles.cardStack)}>{activeItems.map(renderCollabCard)}</div>
      ) : null}
      {historyExpanded && historyItems.length > 0 ? (
        <div {...stylex.props(styles.cardStack)} data-bot-task-board-collab-history="">
          {activeItems.length > 0 ? (
            <div {...stylex.props(styles.collabHistoryHeader)}>
              <span {...stylex.props(styles.collabHistoryLabel)}>
                {t('bot.collab.boardHistoryTitle', 'History')}
              </span>
              {onConfirmCollabItems ? (
                <Button
                  size="mini"
                  variant="ghost"
                  disabled={isBatchConfirmingHistory}
                  data-bot-task-board-collab-clear-history=""
                  onClick={() => {
                    setHistoryExpanded(false);
                    runConfirm(historyItems);
                  }}
                >
                  {t('bot.collab.clearHistoryAction', 'Clear')}
                </Button>
              ) : null}
            </div>
          ) : null}
          {historyItems.map(renderCollabCard)}
        </div>
      ) : null}
    </section>
  );
}

/** Right-side Task Card board for the workspace Bot. */
export function BotTaskBoard({
  coordinatorSessionId,
  onOpenSession,
  onOpenPr,
  onJumpToMessage,
  onSendCoordinatorPrompt,
  onPrefillCoordinatorPrompt,
  hideTitle = false,
}: {
  coordinatorSessionId: string | null;
  onOpenSession?: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  onJumpToMessage?: (turnId: string) => void;
  onSendCoordinatorPrompt?: (prompt: string) => void;
  onPrefillCoordinatorPrompt?: (prompt: string) => void;
  hideTitle?: boolean;
}) {
  const router = useRouter();
  const { t } = useTranslation();
  const { cancelRequest, canCancel: canCancelCollab } = useCancelBotCollabRequest();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const { currentUserId } = useMySessionScope();
  const { allActiveSessions } = useVisibleSessionMetas();
  const { allBots, primaryBot } = useWorkspaceBotsCatalog();
  const { botRequestsByBotId } = useWorkspaceCatalog();
  const { members } = useWorkspaceMembers();
  const { dismissedIds: dismissedCollabIds, dismissRequests: dismissCollabRequests } =
    useBotCollabDismissed(primaryBot?.id);
  const botsById = useMemo(
    () => new Map(allBots.map((item) => [item.id, item] as const)),
    [allBots]
  );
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

  const isOwnPrimaryBot = isOwnPrimaryBotSession(primaryBot, botSession?.id, currentUserId);

  const outgoingCollabRequests = useMemo<BotTaskBoardCollabItem[]>(() => {
    if (!isOwnPrimaryBot || !currentUserId || !botRequestsByBotId) return [];
    const collected: BotTaskBoardCollabItem[] = [];
    for (const reqMap of Object.values(botRequestsByBotId)) {
      for (const req of Object.values(reqMap)) {
        if (dismissedCollabIds.has(req.id)) continue;
        const visibleStatus = toRequesterVisibleCollabStatus(req.status);
        if (req.fromUserId === currentUserId) {
          const targetBot = botsById.get(req.toBotId);
          const targetOwnerName =
            resolveWorkspaceMemberDisplayName(members, req.toOwnerUserId) ||
            req.toOwnerName?.trim() ||
            targetBot?.name ||
            req.toBotName;
          collected.push({
            request: req,
            direction: 'outgoing',
            targetOwnerName,
            targetAvatarUrl: targetBot?.avatarUrl ?? null,
            visibleStatus,
          });
        } else if (req.toOwnerUserId === currentUserId) {
          const requesterBot = findPrimaryWorkspaceBot(allBots, req.fromUserId);
          const requesterName =
            resolveWorkspaceMemberDisplayName(members, req.fromUserId) ||
            req.fromUserName?.trim() ||
            req.fromUserId;
          collected.push({
            request: req,
            direction: 'incoming',
            targetOwnerName: requesterName,
            targetAvatarUrl: requesterBot?.avatarUrl ?? null,
            visibleStatus,
          });
        }
      }
    }
    const rank = (status: RequesterVisibleCollabStatus) => (isActiveCollabStatus(status) ? 0 : 1);
    collected.sort(
      (a, b) =>
        rank(a.visibleStatus) - rank(b.visibleStatus) ||
        (b.request.updatedAt || b.request.createdAt) - (a.request.updatedAt || a.request.createdAt)
    );
    return collected.slice(0, MAX_BOARD_COLLAB_REQUESTS);
  }, [
    allBots,
    botRequestsByBotId,
    botsById,
    currentUserId,
    dismissedCollabIds,
    isOwnPrimaryBot,
    members,
  ]);

  const handleConfirmCollabItems = useCallback(
    async (items: readonly BotTaskBoardCollabItem[]) => {
      if (items.length === 0) return;
      const idsToDismiss: string[] = [];
      for (const item of items) {
        const { request } = item;
        const isIncomingPendingNotify =
          item.direction === 'incoming' &&
          request.status === 'pending' &&
          resolveBotCollabRequestKind(request) === 'notify';
        if (isIncomingPendingNotify) {
          const targetBot = botsById.get(request.toBotId);
          if (targetBot && workspaceId) {
            const response = await sendBotCollabRequestAction({
              bot: targetBot,
              workspaceId,
              action: {
                kind: 'acknowledge',
                toBotId: targetBot.id,
                requestId: request.id,
              },
              t,
            });
            if (!response) continue;
          }
        }
        idsToDismiss.push(request.id);
      }
      if (idsToDismiss.length > 0) {
        dismissCollabRequests(idsToDismiss);
      }
    },
    [botsById, dismissCollabRequests, t, workspaceId]
  );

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
      outgoingCollabRequests={outgoingCollabRequests}
      onCancelCollabRequest={canCancelCollab ? cancelRequest : undefined}
      onConfirmCollabItems={primaryBot ? handleConfirmCollabItems : undefined}
      onJumpToCollabRequest={
        onJumpToMessage
          ? (requestId, item) =>
              onJumpToMessage(
                item.direction === 'incoming'
                  ? `bot_collab_receipt:${requestId}`
                  : `bot_collab_request:${requestId}`
              )
          : undefined
      }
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
  outgoingCollabRequests = [],
  onCancelCollabRequest,
  onConfirmCollabItems,
  onJumpToCollabRequest,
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
  outgoingCollabRequests?: readonly BotTaskBoardCollabItem[];
  onCancelCollabRequest?: (request: BotCollabRequestDoc) => Promise<unknown> | void;
  onConfirmCollabItems?: (items: readonly BotTaskBoardCollabItem[]) => Promise<unknown> | void;
  onJumpToCollabRequest?: (requestId: string, item: BotTaskBoardCollabItem) => void;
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
    board.needsYou.length +
    board.working.length +
    board.review.length +
    board.accepted.length +
    outgoingCollabRequests.length;
  const activeCollabCount = outgoingCollabRequests.filter((item) =>
    isActiveCollabStatus(item.visibleStatus)
  ).length;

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
          {activeCollabCount > 0 ? (
            <span {...stylex.props(styles.summaryItem)}>
              <span {...stylex.props(styles.summaryDot, styles.dotAccent)} />
              {t('bot.collab.boardSectionTitle', 'Colleague messages')} {activeCollabCount}
            </span>
          ) : null}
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

      <BotTaskBoardCollabSection
        items={outgoingCollabRequests}
        onCancelCollabRequest={onCancelCollabRequest}
        onConfirmCollabItems={onConfirmCollabItems}
        onJumpToCollabRequest={onJumpToCollabRequest}
      />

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
        primarySessionId !== null && row.bucket !== 'accepted' && botSurface.elevatedHover,
        row.bucket === 'needsYou' && botSurface.cardNeedsYouRing,
        row.bucket === 'accepted' && styles.cardAccepted
      )}
    >
      <span {...stylex.props(styles.markCell)}>
        {row.bucket === 'accepted' ? (
          <span {...stylex.props(styles.acceptedMark, botSurface.toneSuccess)}>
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
            {row.externalRefs.slice(0, 2).map((ref) => {
              const title = `${ref.kind}: ${ref.label ?? ref.uri}`;
              const label = ref.label ?? ref.kind;
              return isSafeExternalUrl(ref.uri) ? (
                <a
                  key={ref.uri}
                  href={ref.uri}
                  target="_blank"
                  rel="noreferrer"
                  title={title}
                  onClick={(event) => event.stopPropagation()}
                  {...stylex.props(styles.signal, styles.signalLink)}
                >
                  <span>{label}</span>
                  <ExternalLink size={10} aria-hidden="true" />
                </a>
              ) : (
                <span key={ref.uri} title={title} {...stylex.props(styles.signal)}>
                  {label}
                </span>
              );
            })}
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
