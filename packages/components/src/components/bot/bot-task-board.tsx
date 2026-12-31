import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import { toast } from '@/lib/toast';
import {
  canManageWorkspaceBot,
  DEFAULT_BOT_NAME,
  findPrimaryWorkspaceBot,
  getServerNow,
  isSharedTeamBot,
  readSessionBotId,
  resolveBotChildSessionScopeForUser,
  resolveBotCollabRequestKind,
  toRequesterVisibleCollabStatus,
  type BotChildSessionScope,
  type BotCollabRequestDoc,
  type BotId,
  type BotWorkItemDoc,
  type SessionId,
  type SessionMeta,
  type SessionPullRequestView,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import {
  resolveBotAvatarUrl,
  useAllWorkspaceBotCollabRequests,
  useBotProfileForSession,
  useWorkspaceBotById,
  useWorkspaceBotsCatalog,
  useWorkspaceBotWorkItemActions,
  useWorkspaceBotWorkItems,
} from '@/hooks/use-workspace-bots-catalog';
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
import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { Check, ChevronDown, ChevronRight, History } from 'lucide-react';
import { useCallback, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  sidebarCollapsedOpenedBySessionsAtom,
  toggleSidebarCollapsedOpenedBySessionAtom,
} from '@/atoms/focus-layer';
import { sessionLiveStatusesAtom } from '@/atoms/presence';
import { sessionSendStatesAtom } from '@/atoms/session-send-status';
import { allSessionsIncludingArchivedAtom } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom, type SessionDocDraft } from '@/atoms/runtime';
import { buildChildSessionsByParent } from '@/components/sessions/session-list-rows';
import { useMySessionScope, useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { useBotHostedSessions } from '@/hooks/use-bot-hosted-sessions';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useVisibleLocalProjectsFromMachineIndex } from '@/hooks/use-visible-local-projects';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { buildSidebarParentLookup } from '@/lib/session-opened-by-tree';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { useStableNow } from '@/hooks/use-stable-now';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useConversationVersion } from '@/hooks/use-conversation-view';
import type { ConversationView } from '@/lib/conversation-view';
import {
  buildBotTaskBoard,
  buildBotTaskBoardSections,
  BOT_TASK_BOARD_BUCKETS,
  extractBotTaskLatestContext,
  flattenBotTaskTree,
  resolveBotTaskConversationContext,
  type BotTaskBoard as BotTaskBoardData,
  type BotTaskBoardBucket,
  type BotTaskBoardRow,
  type BotTaskTreeNode,
  type BotTaskConversationContext,
} from './bot-task-board-model';
import { BotTaskBoardList, BotTaskBoardListRow, BotTaskSubtasks } from './bot-task-board-row';
import { ProjectTaskRow } from './bot-task-board-task-row';

const styles = stylex.create({
  column: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
    height: '100%',
    overflowY: 'auto',
    padding: space[3],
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
  section: { display: 'flex', flexDirection: 'column', gap: space[1], minWidth: 0 },
  // Same insets and lead column as a row, so headings and titles share one edge.
  headingRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    height: 28,
    paddingInline: space[2],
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
    gap: space[1.5],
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
  headingToggle: { cursor: 'pointer' },
  headingLead: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  headingCount: {
    fontWeight: 500,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  dot: { width: 7, height: 7, borderRadius: radius.full },
  dotWarning: { backgroundColor: colors.warning },
  dotAccent: { backgroundColor: colors.accent },
  dotSuccess: { backgroundColor: colors.success },
  collabTitle: { display: 'flex', alignItems: 'center', gap: space[1.5], minWidth: 0 },
  collabAvatar: {
    width: 16,
    height: 16,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.secondaryBackground,
    objectFit: 'contain',
  },
  collabAvatarCover: { objectFit: 'cover' },
  truncate: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  collabDetail: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  collabReply: { color: colors.label },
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
    textWrap: 'balance',
  },
  emptyBody: { margin: 0, maxWidth: '22rem', textWrap: 'pretty' },
});

const BUCKET_LABELS: Record<BotTaskBoardBucket, [key: string, fallback: string]> = {
  needsYou: ['bot.board.needsYou', 'Needs you'],
  working: ['bot.board.working', 'In progress'],
  review: ['bot.board.review', 'To review'],
  accepted: ['bot.board.accepted', 'Accepted'],
};

type SectionTone = 'warning' | 'accent' | 'success';

const BUCKET_TONES: Partial<Record<BotTaskBoardBucket, SectionTone>> = {
  needsYou: 'warning',
  working: 'accent',
  review: 'success',
};

/** Fills a heading's lead column: a disclosure for folding sections, else a tone dot. */
function SectionLead({
  tone,
  collapsed = null,
}: {
  tone?: SectionTone;
  collapsed?: boolean | null;
}) {
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <span {...stylex.props(styles.headingLead)} aria-hidden="true">
      {collapsed !== null ? (
        <Chevron size={14} />
      ) : tone ? (
        <span
          {...stylex.props(
            styles.dot,
            tone === 'warning' && styles.dotWarning,
            tone === 'accent' && styles.dotAccent,
            tone === 'success' && styles.dotSuccess
          )}
        />
      ) : null}
    </span>
  );
}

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

type BotWorkItemStore =
  | {
      readonly kind: 'flock';
      readonly bot: WorkspaceBot;
      readonly items: Readonly<Record<string, BotWorkItemDoc>>;
      readonly upsert: (botId: BotId, doc: BotWorkItemDoc) => Promise<void>;
    }
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | { readonly kind: 'none' };

type ResolvedBotTaskTarget = {
  readonly runtime: ReturnType<typeof useAtomValue<typeof activeWorkspaceRuntimeAtom>>;
  readonly currentUserId: string | null;
  readonly allActiveSessions: SessionMeta[];
  readonly allSessionsIncludingArchived: readonly SessionMeta[];
  readonly resolvedCoordinatorSessionId: string | null;
  readonly resolvedCoordinatorMeta: SessionMeta | null;
  readonly bot: WorkspaceBot | null;
  readonly sessionScope: BotChildSessionScope;
  readonly store: BotWorkItemStore;
};

/**
 * Single authoritative target resolver for Bot Task Board reads and mutations,
 * ensuring the work-item store (`flock` vs `session`) and child-session scope
 * (`team_shared` vs `owner_only`) never drift and only open one Flock room lease.
 */
function useResolvedBotTaskTarget(coordinatorSessionId: string | null): ResolvedBotTaskTarget {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { currentUserId } = useMySessionScope();
  const { allActiveSessions } = useVisibleSessionMetas();
  const allSessionsIncludingArchived = useAtomValue(allSessionsIncludingArchivedAtom);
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
  const bot = useWorkspaceBotById(
    readSessionBotId(resolvedCoordinatorMeta) ?? resolvedCoordinatorSessionId
  );
  const isSharedTeamThread = Boolean(
    bot && isSharedTeamBot(bot) && resolvedCoordinatorSessionId === bot.activeSessionId
  );
  const useFlock = Boolean(
    bot && (canManageWorkspaceBot(bot, currentUserId) || isSharedTeamThread)
  );
  const flockWorkItems = useWorkspaceBotWorkItems(useFlock ? bot?.id : null);
  const { upsert: upsertBotWorkItem } = useWorkspaceBotWorkItemActions();
  const sessionScope = useMemo(
    () => resolveBotChildSessionScopeForUser(isSharedTeamThread ? bot : null, currentUserId),
    [bot, currentUserId, isSharedTeamThread]
  );
  const store = useMemo<BotWorkItemStore>(
    () =>
      useFlock && bot
        ? { kind: 'flock', bot, items: flockWorkItems, upsert: upsertBotWorkItem }
        : resolvedCoordinatorSessionId
          ? { kind: 'session', sessionId: resolvedCoordinatorSessionId as SessionId }
          : { kind: 'none' },
    [bot, flockWorkItems, resolvedCoordinatorSessionId, upsertBotWorkItem, useFlock]
  );
  return {
    runtime,
    currentUserId,
    allActiveSessions,
    allSessionsIncludingArchived,
    resolvedCoordinatorSessionId,
    resolvedCoordinatorMeta,
    bot,
    sessionScope,
    store,
  };
}

function mutateBotWorkItem(
  target: Pick<ResolvedBotTaskTarget, 'runtime' | 'store'>,
  spec: {
    readonly flock: (
      items: Readonly<Record<string, BotWorkItemDoc>>
    ) => BotWorkItemDoc | null | undefined;
    readonly session: (draft: SessionDocDraft) => void;
    readonly errorMessage: string;
  }
): void {
  if (!target.runtime || target.store.kind === 'none') return;
  if (target.store.kind === 'flock') {
    const nextDoc = spec.flock(target.store.items);
    if (!nextDoc) return;
    void target.store.upsert(target.store.bot.id, nextDoc).catch(() => {
      toast.error(spec.errorMessage);
    });
    return;
  }
  void target.runtime.sendResources
    .withSessionStore(target.store.sessionId, (store) => {
      store.setState(spec.session);
    })
    .catch(() => {
      toast.error(spec.errorMessage);
    });
}

function useBotWorkItemMutations(target: Pick<ResolvedBotTaskTarget, 'runtime' | 'store'>) {
  const { t } = useTranslation();

  /**
   * A standalone task (no member conversation) is finished on the coordinator's
   * own work-item row, so marking it done is a local write the coordinator reads
   * in its next project delta, never a message that wakes it.
   */
  const completeStandalone = useCallback(
    (workItemId: string) => {
      const doneAt = getServerNow();
      mutateBotWorkItem(target, {
        flock: (items) => {
          const existing = items[workItemId];
          return existing
            ? { ...existing, stage: 'done', acceptedAt: doneAt, updatedAt: doneAt }
            : null;
        },
        session: (draft) => {
          const item = draft.workItems?.[workItemId];
          if (!item) return;
          item.stage = 'done';
          item.acceptedAt = doneAt;
          item.updatedAt = doneAt;
        },
        errorMessage: t('bot.board.acceptFailed', 'Could not accept the task'),
      });
    },
    [t, target]
  );

  /** Moves a Needs-You task card into the collapsible Ignored section via `archivedAt`. */
  const ignoreTask = useCallback(
    (row: BotTaskBoardRow) => {
      const now = getServerNow();
      const archivedAt = row.isStandalone ? now : Math.max(now, row.latestMessageAt);
      const fallbackTitle = row.workItemTitle?.trim() || row.session?.title?.trim() || undefined;
      const fallbackCreatedAt = row.session ? Date.parse(row.session.createdAt) || now : now;
      mutateBotWorkItem(target, {
        flock: (items) => {
          const existing = items[row.workItemId];
          return existing
            ? { ...existing, archivedAt, updatedAt: Math.max(existing.updatedAt || 0, now) }
            : {
                id: row.workItemId,
                ...(fallbackTitle ? { title: fallbackTitle } : {}),
                archivedAt,
                createdAt: fallbackCreatedAt,
                updatedAt: now,
              };
        },
        session: (draft) => {
          const workItems = (draft.workItems ??= {});
          const existing = workItems[row.workItemId];
          if (existing) {
            existing.archivedAt = archivedAt;
            existing.updatedAt = Math.max(existing.updatedAt || 0, now);
          } else {
            workItems[row.workItemId] = {
              id: row.workItemId,
              title: fallbackTitle,
              stage: undefined,
              origin: undefined,
              summary: undefined,
              progressNote: undefined,
              pendingAction: undefined,
              mode: undefined,
              externalRefs: undefined,
              acceptedAt: undefined,
              archivedAt,
              createdAt: fallbackCreatedAt,
              updatedAt: now,
            };
          }
        },
        errorMessage: t('bot.board.ignoreFailed', 'Could not ignore the task'),
      });
    },
    [t, target]
  );

  /** Restores an ignored task card back to its live board bucket by clearing `archivedAt`. */
  const restoreTask = useCallback(
    (row: BotTaskBoardRow) => {
      const now = getServerNow();
      mutateBotWorkItem(target, {
        flock: (items) => {
          const existing = items[row.workItemId];
          if (!existing || existing.archivedAt === undefined) return null;
          const { archivedAt: _removed, ...rest } = existing;
          return { ...rest, updatedAt: Math.max(existing.updatedAt || 0, now) };
        },
        session: (draft) => {
          const item = draft.workItems?.[row.workItemId];
          if (!item || item.archivedAt === undefined) return;
          delete item.archivedAt;
          item.updatedAt = Math.max(item.updatedAt || 0, now);
        },
        errorMessage: t('bot.board.restoreFailed', 'Could not restore the task'),
      });
    },
    [t, target]
  );

  return { completeStandalone, ignoreTask, restoreTask };
}

function useBotTaskBoardDataFromTarget(
  target: ResolvedBotTaskTarget,
  includeArchived: boolean
): BotTaskBoardData {
  const visibleMachineIndex = useVisibleMachineMetas({ includeMachineFlock: false });
  const { projects: visibleLocalProjects } =
    useVisibleLocalProjectsFromMachineIndex(visibleMachineIndex);
  const liveStatuses = useAtomValue(sessionLiveStatusesAtom);
  const sendStates = useAtomValue(sessionSendStatesAtom);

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

  const { doc: coordinatorDoc } = useSessionDoc(
    target.store.kind === 'session' ? target.store.sessionId : EMPTY_SESSION_ID,
    {
      enabled: target.store.kind === 'session',
      syncEnabled: false,
    }
  );
  const effectiveWorkItems =
    target.store.kind === 'flock'
      ? target.store.items
      : target.store.kind === 'session'
        ? coordinatorDoc.workItems
        : undefined;

  const acceptedChildSessions = useMemo(
    () =>
      target.allSessionsIncludingArchived.filter(
        (session) =>
          session.isArchived === true &&
          (includeArchived || typeof session.botTaskAcceptedAt === 'number')
      ),
    [includeArchived, target.allSessionsIncludingArchived]
  );

  const boardSessions = useMemo(
    () =>
      acceptedChildSessions.length === 0
        ? target.allActiveSessions
        : [...target.allActiveSessions, ...acceptedChildSessions],
    [acceptedChildSessions, target.allActiveSessions]
  );

  const childSessionsByParent = useMemo(
    () => buildChildSessionsByParent(boardSessions),
    [boardSessions]
  );

  const parentLookup = useMemo(
    () => buildSidebarParentLookup(target.allActiveSessions, target.allSessionsIncludingArchived),
    [target.allActiveSessions, target.allSessionsIncludingArchived]
  );

  const hostedSessions = useBotHostedSessions();
  const hostBotId = target.bot?.id ?? null;
  const hostedSessionIds = useMemo(
    () => new Set([...hostedSessions].flatMap(([id, botId]) => (botId === hostBotId ? [id] : []))),
    [hostBotId, hostedSessions]
  );

  return useMemo(
    () =>
      buildBotTaskBoard({
        sessions: boardSessions,
        childSessionsByParent,
        coordinatorSessionId: target.resolvedCoordinatorSessionId,
        botId: target.store.kind === 'flock' ? target.store.bot.id : null,
        hostedSessionIds,
        sessionScope: target.sessionScope,
        liveSessionStatuses: liveStatuses,
        sendStates,
        workItems: effectiveWorkItems,
        includeArchived,
        machineNamesById,
        localProjectNamesByKey,
        parentLookup,
      }),
    [
      boardSessions,
      childSessionsByParent,
      effectiveWorkItems,
      hostedSessionIds,
      includeArchived,
      liveStatuses,
      localProjectNamesByKey,
      machineNamesById,
      parentLookup,
      sendStates,
      target.resolvedCoordinatorSessionId,
      target.sessionScope,
      target.store,
    ]
  );
}

/**
 * Every task this Bot opened, keyed by both `workItemId` and each member
 * `sessionId` (including accepted/archived/ignored ones), so conversation chips
 * and action cards share the board's exact titles and states.
 */
export function useBotTasksData(
  coordinatorSessionId: string | null
): ReadonlyMap<string, BotTaskBoardRow> {
  const target = useResolvedBotTaskTarget(coordinatorSessionId);
  const board = useBotTaskBoardDataFromTarget(target, true);
  return useMemo(() => {
    const tasks = new Map<string, BotTaskBoardRow>();
    const indexRow = (row: BotTaskBoardRow) => {
      tasks.set(row.workItemId, row);
      for (const member of row.members) {
        tasks.set(member.session.id, row);
      }
    };
    for (const bucket of BOT_TASK_BOARD_BUCKETS) {
      for (const row of board[bucket]) {
        indexRow(row);
      }
    }
    for (const row of board.ignored) {
      indexRow(row);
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
    const collabTitle = isIncoming
      ? isNotify
        ? t('bot.collab.incomingNotifyTitle', 'Message from {{name}}', { name: targetOwnerName })
        : t('bot.collab.incomingReceiptTitle', 'Request from {{name}}', { name: targetOwnerName })
      : isNotify
        ? t('bot.collab.notifyCardTitle', 'Message to {{name}}', { name: targetOwnerName })
        : t('bot.collab.cardTitle', 'Request to {{name}}', { name: targetOwnerName });
    return (
      <BotTaskBoardListRow
        key={request.id}
        data-bot-task-board-collab-id={request.id}
        data-bot-task-board-collab-kind={requestKind}
        data-bot-task-board-collab-direction={isIncoming ? 'incoming' : 'outgoing'}
        data-bot-task-board-collab-status={visibleStatus}
        quiet={!isActive}
        onLocate={
          canJump && onJumpToCollabRequest
            ? () => onJumpToCollabRequest(request.id, item)
            : undefined
        }
        titleTooltip={collabTitle}
        title={
          <span {...stylex.props(styles.collabTitle)}>
            <img
              src={targetAvatarUrl || coordinatorIdleAvatarUrl}
              alt=""
              width={16}
              height={16}
              draggable={false}
              {...stylex.props(
                styles.collabAvatar,
                Boolean(targetAvatarUrl) && styles.collabAvatarCover
              )}
            />
            <span {...stylex.props(styles.truncate)}>{collabTitle}</span>
          </span>
        }
        status={<span>{relTime}</span>}
        badge={
          <BotCollabStatusBadge
            status={visibleStatus}
            kind={requestKind}
            hasReply={Boolean(replyText)}
            isIncoming={isIncoming}
          />
        }
        update={outcomePreview || request.prompt}
        actions={
          <>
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
          </>
        }
        details={
          <>
            <p data-text-selectable="" {...stylex.props(styles.collabDetail)}>
              {request.prompt}
            </p>
            {outcomePreview ? (
              <p data-text-selectable="" {...stylex.props(styles.collabDetail, styles.collabReply)}>
                {outcomePreview}
              </p>
            ) : null}
          </>
        }
      />
    );
  };

  return (
    <section {...stylex.props(styles.section)} data-bot-task-board-collab="">
      <div {...stylex.props(styles.headingRow)}>
        <h3 {...stylex.props(styles.heading)}>
          <SectionLead tone="accent" />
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
        <BotTaskBoardList>{activeItems.map(renderCollabCard)}</BotTaskBoardList>
      ) : null}
      {historyExpanded && historyItems.length > 0 ? (
        <div {...stylex.props(styles.section)} data-bot-task-board-collab-history="">
          {activeItems.length > 0 ? (
            <div {...stylex.props(styles.headingRow)}>
              <span {...stylex.props(styles.heading)}>
                <SectionLead />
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
          <BotTaskBoardList>{historyItems.map(renderCollabCard)}</BotTaskBoardList>
        </div>
      ) : null}
    </section>
  );
}

/** Right-side Task Card board for the workspace Bot. */
export function BotTaskBoard({
  coordinatorSessionId,
  conversationView = null,
  onOpenSession,
  onOpenPr,
  onJumpToMessage,
  onSendCoordinatorPrompt,
  onPrefillCoordinatorPrompt,
  hideTitle = false,
}: {
  coordinatorSessionId: string | null;
  conversationView?: ConversationView | null;
  onOpenSession?: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  onJumpToMessage?: (turnId: string) => void;
  onSendCoordinatorPrompt?: (prompt: string) => void;
  onPrefillCoordinatorPrompt?: (prompt: string) => void;
  hideTitle?: boolean;
}) {
  const router = useRouter();
  const { t } = useTranslation();
  const conversationVersion = useConversationVersion(conversationView);
  const taskContextByKey = useMemo(
    () => extractBotTaskLatestContext(conversationView),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversationVersion, conversationView]
  );
  const { cancelRequest, canCancel: canCancelCollab } = useCancelBotCollabRequest();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const target = useResolvedBotTaskTarget(coordinatorSessionId);
  const { currentUserId } = target;
  const { allBots, primaryBot, avatarsByBotId } = useWorkspaceBotsCatalog();
  const { members } = useWorkspaceMembers();
  const { dismissedIds: dismissedCollabIds, dismissRequests: dismissCollabRequests } =
    useBotCollabDismissed(primaryBot?.id);
  const botsById = useMemo(
    () => new Map(allBots.map((item) => [item.id, item] as const)),
    [allBots]
  );
  const botSession = target.resolvedCoordinatorMeta;
  const botProfile = useBotProfileForSession(botSession, coordinatorSessionId);
  const botDisplayName = botProfile?.name ?? primaryBot?.name ?? DEFAULT_BOT_NAME;
  const board = useBotTaskBoardDataFromTarget(target, false);
  const acceptTasks = useAcceptBotTasks();
  const { completeStandalone, ignoreTask, restoreTask } = useBotWorkItemMutations(target);

  const isOwnPrimaryBot = isOwnPrimaryBotSession(primaryBot, botSession?.id, currentUserId);
  const botRequestsByBotId = useAllWorkspaceBotCollabRequests(isOwnPrimaryBot);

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
            targetAvatarUrl: resolveBotAvatarUrl(targetBot, avatarsByBotId),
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
            targetAvatarUrl: resolveBotAvatarUrl(requesterBot, avatarsByBotId),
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
    avatarsByBotId,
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
      taskContextByKey={taskContextByKey}
      outgoingCollabRequests={outgoingCollabRequests}
      onCancelCollabRequest={canCancelCollab ? cancelRequest : undefined}
      onConfirmCollabItems={primaryBot ? handleConfirmCollabItems : undefined}
      onJumpToMessage={onJumpToMessage}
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
      onCompleteStandalone={coordinatorSessionId || primaryBot ? completeStandalone : undefined}
      onIgnoreTask={coordinatorSessionId || primaryBot ? ignoreTask : undefined}
      onRestoreTask={coordinatorSessionId || primaryBot ? restoreTask : undefined}
      onSendCoordinatorPrompt={onSendCoordinatorPrompt}
      onPrefillCoordinatorPrompt={onPrefillCoordinatorPrompt}
      hideTitle={hideTitle}
    />
  );
}

type TaskRowActions = Omit<
  ComponentProps<typeof ProjectTaskRow>,
  'row' | 'tree' | 'foldedRows' | 'parentOrigin' | 'conversationContext'
>;

/** One section's trees, sharing the Sidebar's fold state for the same conversation. */
function BotTaskTreeRows({
  nodes,
  taskContextByKey,
  ...actions
}: {
  nodes: readonly BotTaskTreeNode[];
  taskContextByKey?: ReadonlyMap<string, BotTaskConversationContext> | null;
} & TaskRowActions) {
  const collapsedIds = useAtomValue(sidebarCollapsedOpenedBySessionsAtom);
  const toggleCollapsed = useSetAtom(toggleSidebarCollapsedOpenedBySessionAtom);

  const renderNode = (
    node: BotTaskTreeNode,
    depth: number,
    parent?: BotTaskBoardRow
  ): ReactNode[] => {
    const row = node.item;
    const foldId = row.session?.id ?? row.workItemId;
    const expanded = collapsedIds[foldId] !== true;
    const subtasks = expanded
      ? node.children.flatMap((child) => renderNode(child, depth + 1, row))
      : [];
    return [
      <ProjectTaskRow
        key={row.workItemId}
        {...actions}
        row={row}
        tree={{
          depth,
          childCount: node.children.length,
          expanded,
          onToggle: () => toggleCollapsed(foldId),
        }}
        parentOrigin={parent?.origin}
        foldedRows={expanded ? undefined : flattenBotTaskTree(node.children)}
        conversationContext={resolveBotTaskConversationContext(row, taskContextByKey)}
      />,
      ...(depth === 0 && subtasks.length > 0
        ? [<BotTaskSubtasks key={`${row.workItemId}:subtasks`}>{subtasks}</BotTaskSubtasks>]
        : subtasks),
    ];
  };
  return nodes.flatMap((node) => renderNode(node, 0));
}

/** Pure presentation of the Task Card board — also mounted by Storybook. */
export function BotTaskBoardView({
  board,
  botName = DEFAULT_BOT_NAME,
  taskContextByKey,
  outgoingCollabRequests = [],
  onCancelCollabRequest,
  onConfirmCollabItems,
  onJumpToMessage,
  onJumpToCollabRequest,
  getSessionHref,
  onOpenSession,
  onOpenPr,
  onAcceptTasks,
  onCompleteStandalone,
  onIgnoreTask,
  onRestoreTask,
  onSendCoordinatorPrompt,
  onPrefillCoordinatorPrompt,
  hideTitle = false,
}: {
  board: BotTaskBoardData;
  botName?: string;
  taskContextByKey?: ReadonlyMap<string, BotTaskConversationContext> | null;
  outgoingCollabRequests?: readonly BotTaskBoardCollabItem[];
  onCancelCollabRequest?: (request: BotCollabRequestDoc) => Promise<unknown> | void;
  onConfirmCollabItems?: (items: readonly BotTaskBoardCollabItem[]) => Promise<unknown> | void;
  onJumpToMessage?: (turnId: string) => void;
  onJumpToCollabRequest?: (requestId: string, item: BotTaskBoardCollabItem) => void;
  getSessionHref: (sessionId: string) => string;
  onOpenSession: (sessionId: string) => void;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  /** Marks finished tasks as reviewed; omitted where accepting is not offered. */
  onAcceptTasks?: (sessionIds: readonly string[]) => void;
  /** Marks a standalone task (no conversation) done on the coordinator's work-item row. */
  onCompleteStandalone?: (workItemId: string) => void;
  /** Moves a Needs-You task card into the collapsible Ignored section. */
  onIgnoreTask?: (row: BotTaskBoardRow) => void;
  /** Restores an ignored task card back to its live section. */
  onRestoreTask?: (row: BotTaskBoardRow) => void;
  onSendCoordinatorPrompt?: (prompt: string) => void;
  onPrefillCoordinatorPrompt?: (prompt: string) => void;
  hideTitle?: boolean;
}) {
  const { t } = useTranslation();
  const [collapsedByBucket, setCollapsedByBucket] =
    useState<Record<BotTaskBoardBucket, boolean>>(DEFAULT_COLLAPSED_BUCKETS);
  const [ignoredCollapsed, setIgnoredCollapsed] = useState(true);
  const toggleBucket = useCallback((bucket: BotTaskBoardBucket) => {
    setCollapsedByBucket((current) => ({ ...current, [bucket]: !current[bucket] }));
  }, []);

  const sections = useMemo(() => buildBotTaskBoardSections(board), [board]);
  const ignoredRows = board.ignored;
  const activeBoardCount =
    board.needsYou.length +
    board.working.length +
    board.review.length +
    board.accepted.length +
    outgoingCollabRequests.length;
  const totalCount = activeBoardCount + ignoredRows.length;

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
      ) : null}

      <BotTaskBoardCollabSection
        items={outgoingCollabRequests}
        onCancelCollabRequest={onCancelCollabRequest}
        onConfirmCollabItems={onConfirmCollabItems}
        onJumpToCollabRequest={onJumpToCollabRequest}
      />

      {BOT_TASK_BOARD_BUCKETS.map((bucket) => {
        const rows = flattenBotTaskTree(sections[bucket]);
        if (rows.length === 0) return null;
        const [key, fallback] = BUCKET_LABELS[bucket];
        const collapsible = bucket === 'accepted';
        const collapsed = collapsible && collapsedByBucket[bucket];
        // A tree also brings calmer tasks along; the count and the batch leave them out.
        const ownRows = rows.filter((row) => row.bucket === bucket);
        const acceptableSessionIds = ownRows.flatMap((row) =>
          row.members.map((member) => member.session.id)
        );
        const headingContent = (
          <>
            <SectionLead tone={BUCKET_TONES[bucket]} collapsed={collapsible ? collapsed : null} />
            <span>{t(key, fallback)}</span>
            <span {...stylex.props(styles.headingCount)}>{ownRows.length}</span>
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
              <BotTaskBoardList needsYou={bucket === 'needsYou'}>
                <BotTaskTreeRows
                  nodes={sections[bucket]}
                  taskContextByKey={taskContextByKey}
                  getSessionHref={getSessionHref}
                  onOpenSession={onOpenSession}
                  onOpenPr={onOpenPr}
                  onJumpToMessage={onJumpToMessage}
                  onAcceptTasks={onAcceptTasks}
                  onCompleteStandalone={onCompleteStandalone}
                  onIgnoreTask={onIgnoreTask}
                  onSendCoordinatorPrompt={onSendCoordinatorPrompt}
                  onPrefillCoordinatorPrompt={onPrefillCoordinatorPrompt}
                />
              </BotTaskBoardList>
            )}
          </section>
        );
      })}

      {ignoredRows.length > 0 ? (
        <section {...stylex.props(styles.section)} data-bot-task-board-bucket="ignored">
          <div {...stylex.props(styles.headingRow)}>
            <h3 {...stylex.props(styles.heading)}>
              <button
                type="button"
                aria-expanded={!ignoredCollapsed}
                data-bot-task-board-bucket-toggle="ignored"
                onClick={() => setIgnoredCollapsed((prev) => !prev)}
                {...stylex.props(styles.heading, styles.headingToggle)}
              >
                <SectionLead collapsed={ignoredCollapsed} />
                <span>{t('bot.board.ignored', 'Ignored')}</span>
                <span {...stylex.props(styles.headingCount)}>{ignoredRows.length}</span>
              </button>
            </h3>
          </div>
          {ignoredCollapsed ? null : (
            <BotTaskBoardList>
              <BotTaskTreeRows
                nodes={sections.ignored}
                taskContextByKey={taskContextByKey}
                getSessionHref={getSessionHref}
                onOpenSession={onOpenSession}
                onOpenPr={onOpenPr}
                onJumpToMessage={onJumpToMessage}
                onRestoreTask={onRestoreTask}
              />
            </BotTaskBoardList>
          )}
        </section>
      ) : null}
    </aside>
  );
}
