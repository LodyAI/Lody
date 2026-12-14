import {
  deriveCoordinatorWorkItemState,
  isPrimaryBotSession,
  isSessionOwnedByCoordinatorWorkItems,
  isSpecialistBotSession,
  normalizeCoordinatorWorkItemsMap,
  resolveCoordinatorWorkItemNumbers,
  resolveEffectiveWorkItemId,
  resolveSessionPrimaryPullRequest,
  resolveSessionPullRequestViews,
  type CoordinatorCollaborationMode,
  type CoordinatorExternalRef,
  type CoordinatorWorkItemDoc,
  type CoordinatorWorkItemStage,
  type SessionMeta,
  type SessionPullRequestView,
  type SessionStatus,
} from '@lody/shared';
import type { SessionSendState } from '@/lib/session-send-status';
import {
  getEffectiveSessionLastMessageAt,
  sessionHasUnreadMessages,
} from '@/lib/session-read-receipt';
import { getEffectiveSessionActivitySummary } from '@/components/sessions/session-list-rows';
import { isSessionInMyScope } from '@/lib/session-visibility';

/**
 * Where a Bot-dispatched task runs: a local project folder on a machine, a
 * GitHub repository worktree, or a plain chat session on a machine.
 */
export type BotTaskOrigin = {
  readonly kind: 'local' | 'github' | 'machine';
  readonly label: string;
  readonly detail?: string | null;
};

export function resolveBotTaskOrigin(
  session: Pick<SessionMeta, 'project' | 'machineId' | 'repoFullName'>,
  options?: {
    machineNamesById?: ReadonlyMap<string, string>;
    localProjectNamesByKey?: ReadonlyMap<string, string>;
  }
): BotTaskOrigin | null {
  const machineName = options?.machineNamesById?.get(session.machineId)?.trim() || null;
  const project = session.project;
  if (project?.kind === 'local') {
    const key = `${session.machineId}:${project.localProjectId}`;
    const projectName = options?.localProjectNamesByKey?.get(key)?.trim() || project.localProjectId;
    return {
      kind: 'local',
      label: projectName,
      detail: machineName,
    };
  }
  const rawRepo =
    project?.kind === 'github' ? project.repoFullName : (session.repoFullName ?? undefined);
  const repoFullName = rawRepo?.trim();
  if (repoFullName) {
    return {
      kind: 'github',
      label: repoFullName,
      detail: machineName,
    };
  }
  if (machineName) {
    return {
      kind: 'machine',
      label: machineName,
    };
  }
  return null;
}

/**
 * The user's standalone Bot conversation for this workspace: one primary Bot
 * per person per workspace, created through Bot onboarding and unbound from any
 * project. Legacy project-bound or pre-onboarding coordinator sessions are
 * ignored so users cleanly go through Bot onboarding.
 */
export function findWorkspaceBotSession(
  sessions: readonly SessionMeta[],
  userId: string | null | undefined
): SessionMeta | null {
  if (!userId) return null;
  let best: SessionMeta | null = null;
  for (const session of sessions) {
    if (session.isArchived || session.parentSessionId) continue;
    if (!isPrimaryBotSession(session)) continue;
    if (session.userId !== userId) continue;
    if (!best || createdTime(session) > createdTime(best)) {
      best = session;
    }
  }
  return best;
}

export function listWorkspaceSpecialistBotSessions(
  sessions: readonly SessionMeta[],
  userId: string | null | undefined
): SessionMeta[] {
  if (!userId) return [];
  const specialists: SessionMeta[] = [];
  for (const session of sessions) {
    if (session.isArchived || session.parentSessionId) continue;
    if (!isSpecialistBotSession(session)) continue;
    if (session.userId !== userId) continue;
    specialists.push(session);
  }
  specialists.sort((a, b) => createdTime(a) - createdTime(b));
  return specialists;
}

/** Count of active Bot child tasks currently waiting on the user's attention. */
export function countBotNeedsYouTasks(options: {
  sessions: readonly SessionMeta[];
  childSessionsByParent: Map<string, SessionMeta[]>;
  botSessionId: string | null;
  currentUserId: string | null | undefined;
  liveSessionStatuses: ReadonlyMap<string, SessionStatus>;
  sendStates: Readonly<Record<string, SessionSendState>>;
}): number {
  const { botSessionId } = options;
  if (!botSessionId) return 0;
  let count = 0;
  for (const session of options.sessions) {
    if (session.isArchived) continue;
    if (!isSessionInMyScope(session, options.currentUserId)) continue;
    if (!isSessionOwnedByCoordinatorWorkItems(session, botSessionId)) continue;
    const activity = getEffectiveSessionActivitySummary(
      session,
      options.childSessionsByParent,
      options.liveSessionStatuses
    );
    const sendState = options.sendStates[session.id] ?? null;
    if (
      sendState === 'failed' ||
      activity.isWaitingPermission ||
      typeof session.awaitingUserSince === 'number'
    ) {
      count += 1;
    }
  }
  return count;
}

export type BotUnreadTrackerState = {
  readonly sessionId: string | null;
  readonly lastSeenMessageAt: number | null;
  readonly unreadCount: number;
};

export const EMPTY_BOT_UNREAD_TRACKER: BotUnreadTrackerState = {
  sessionId: null,
  lastSeenMessageAt: null,
  unreadCount: 0,
};

type BotUnreadSessionInput = Pick<
  SessionMeta,
  'id' | 'lastMessageAt' | 'lastReadAt' | 'snoozedUntil' | 'isTabClosed' | 'isArchived'
>;

/**
 * Tracks how many new Bot messages have arrived since the Bot conversation was
 * last read, clearing back to 0 as soon as `lastReadAt` catches up.
 */
export function advanceBotUnreadTracker(
  prev: BotUnreadTrackerState,
  session: BotUnreadSessionInput | null | undefined,
  nowMs?: number
): BotUnreadTrackerState {
  if (!session) return EMPTY_BOT_UNREAD_TRACKER;
  const effectiveMessageAt = getEffectiveSessionLastMessageAt(session, nowMs);
  if (!sessionHasUnreadMessages(session, nowMs)) {
    if (
      prev.sessionId === session.id &&
      prev.unreadCount === 0 &&
      prev.lastSeenMessageAt === effectiveMessageAt
    ) {
      return prev;
    }
    return {
      sessionId: session.id,
      lastSeenMessageAt: effectiveMessageAt,
      unreadCount: 0,
    };
  }
  if (prev.sessionId !== session.id) {
    return {
      sessionId: session.id,
      lastSeenMessageAt: effectiveMessageAt,
      unreadCount: 1,
    };
  }
  if (
    effectiveMessageAt !== null &&
    (prev.lastSeenMessageAt === null || effectiveMessageAt > prev.lastSeenMessageAt)
  ) {
    return {
      sessionId: session.id,
      lastSeenMessageAt: effectiveMessageAt,
      unreadCount: prev.unreadCount + 1,
    };
  }
  if (prev.unreadCount === 0) {
    return {
      sessionId: session.id,
      lastSeenMessageAt: effectiveMessageAt,
      unreadCount: 1,
    };
  }
  return prev;
}

export type BotUnreadTrackerMap = Readonly<Record<string, BotUnreadTrackerState>>;

/**
 * Advances unread counters for a collection of Bot sessions (e.g. all active
 * Specialist Bots) while pruning removed/archived IDs and keeping referential
 * identity when nothing changed.
 */
export function advanceBotUnreadTrackers(
  prev: BotUnreadTrackerMap,
  sessions: readonly BotUnreadSessionInput[],
  nowMs?: number
): BotUnreadTrackerMap {
  let changed = false;
  const next: Record<string, BotUnreadTrackerState> = {};
  const liveIds = new Set<string>();
  for (const session of sessions) {
    liveIds.add(session.id);
    const existing = prev[session.id] ?? EMPTY_BOT_UNREAD_TRACKER;
    const updated = advanceBotUnreadTracker(existing, session, nowMs);
    next[session.id] = updated;
    if (updated !== existing || !(session.id in prev)) {
      changed = true;
    }
  }
  if (!changed) {
    for (const id of Object.keys(prev)) {
      if (!liveIds.has(id)) {
        changed = true;
        break;
      }
    }
  }
  return changed ? next : prev;
}

/**
 * Resolves the sidebar unread/attention badge count for the Bot row immediately
 * on the current render (no 1-frame delay when unread state toggles).
 */
export function resolveBotSidebarBadgeCount(options: {
  session: BotUnreadSessionInput | null | undefined;
  tracker: BotUnreadTrackerState;
  needsYouCount: number;
  nowMs?: number;
}): number {
  const { session, tracker, needsYouCount, nowMs } = options;
  if (!session) return Math.max(0, needsYouCount);
  const unread = sessionHasUnreadMessages(session, nowMs)
    ? Math.max(1, tracker.sessionId === session.id ? tracker.unreadCount : 1)
    : 0;
  return Math.max(unread, needsYouCount);
}

const createdTime = (session: SessionMeta): number => Date.parse(session.createdAt) || 0;

export { resolveEffectiveWorkItemId };

/**
 * Ordered pull requests associated with one conversation: primary PR first,
 * followed by remaining associated PRs across any repository (newest first).
 */
export function resolveOrderedSessionPullRequests(session: SessionMeta): SessionPullRequestView[] {
  const all = resolveSessionPullRequestViews(session);
  if (all.length <= 1) return all;
  const primary = resolveSessionPrimaryPullRequest(session);
  const out: SessionPullRequestView[] = [];
  const seen = new Set<string>();
  const push = (view: SessionPullRequestView | null) => {
    if (!view) return;
    const key = view.url.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(view);
  };
  push(primary);
  for (let i = all.length - 1; i >= 0; i -= 1) {
    push(all[i]!);
  }
  return out;
}

export function hasMultiplePullRequestRepos(
  pullRequests: readonly SessionPullRequestView[]
): boolean {
  if (pullRequests.length <= 1) return false;
  let firstRepo: string | null = null;
  for (const pr of pullRequests) {
    const repo = pr.repoFullName?.trim().toLowerCase() || null;
    if (!repo) continue;
    if (firstRepo === null) {
      firstRepo = repo;
    } else if (repo !== firstRepo) {
      return true;
    }
  }
  return false;
}

/**
 * Task states, in the order the user should look at them. "Needs you" is a
 * pending permission or question, or an input that failed to send. A finished
 * task waits for the user's review ("To review") until the user accepts it; new
 * activity after acceptance sends it back to review.
 */
export type ProjectBoardBucket = 'needsYou' | 'working' | 'review' | 'accepted';
export const PROJECT_BOARD_BUCKETS: readonly ProjectBoardBucket[] = [
  'needsYou',
  'working',
  'review',
  'accepted',
];

export type ProjectBoardSessionMember = {
  session: SessionMeta;
  role: string | null;
  bucket: ProjectBoardBucket;
  isWorking: boolean;
  isWaitingPermission: boolean;
  hasUnreadMessages: boolean;
  sendState: SessionSendState | null;
  latestMessageAt: number;
  pullRequests: readonly SessionPullRequestView[];
};

export type ProjectBoardRow = {
  workItemId: string;
  workItemTitle: string | null;
  stage: CoordinatorWorkItemStage;
  summary: string | null;
  progressNote: string | null;
  pendingAction: string | null;
  isStandalone: boolean;
  collaborationMode: CoordinatorCollaborationMode;
  externalRefs: readonly CoordinatorExternalRef[];
  members: readonly ProjectBoardSessionMember[];
  session: SessionMeta | null;
  bucket: ProjectBoardBucket;
  /** `T<n>` for a work item this coordinator opened, in creation order. */
  taskNumber: number | null;
  /** In the project but not opened by this coordinator. */
  createdManually: boolean;
  isWorking: boolean;
  isWaitingPermission: boolean;
  hasUnreadMessages: boolean;
  sendState: SessionSendState | null;
  latestMessageAt: number;
  pullRequest: SessionPullRequestView | null;
  pullRequests: readonly SessionPullRequestView[];
  /** Cross-project / cross-machine origin of the lead task session, if any. */
  origin?: BotTaskOrigin | null;
};

export type ProjectBoardPullRequestSummary = {
  readonly total: number;
  readonly mergeable: number;
  readonly merged: number;
  readonly failingCi: number;
  readonly pendingCi: number;
  readonly conflicts: number;
  readonly draft: number;
  readonly open: number;
};

export function summarizeProjectBoardPullRequests(
  pullRequests: readonly SessionPullRequestView[]
): ProjectBoardPullRequestSummary {
  let mergeable = 0;
  let merged = 0;
  let failingCi = 0;
  let pendingCi = 0;
  let conflicts = 0;
  let draft = 0;
  let open = 0;
  for (const pr of pullRequests) {
    if (pr.status === 'merged') {
      merged += 1;
      continue;
    }
    if (pr.status === 'closed') continue;
    if (pr.status === 'draft') draft += 1;
    else open += 1;
    if (pr.state?.m === 'd') conflicts += 1;
    if (pr.state?.s === 'f' || pr.state?.s === 'e') failingCi += 1;
    else if (pr.state?.s === 'p') pendingCi += 1;
    if (pr.readiness === 'y') mergeable += 1;
  }
  return {
    total: pullRequests.length,
    mergeable,
    merged,
    failingCi,
    pendingCi,
    conflicts,
    draft,
    open,
  };
}

export type ProjectBoard = Record<ProjectBoardBucket, ProjectBoardRow[]>;

/**
 * Stable task numbers: delegates to the shared `@lody/shared` WorkItem numbering
 * kernel so the Project Board, `<project_facts_delta>`, and CodeMode watches
 * always assign identical `T1..Tn` numbers across all `0..N`-member WorkItems.
 */
export function buildCoordinatorTaskNumbers(
  sessions: readonly SessionMeta[],
  coordinatorSessionId: string | null,
  workItems?: Readonly<Record<string, CoordinatorWorkItemDoc>>
): Map<string, number> {
  return resolveCoordinatorWorkItemNumbers(sessions, coordinatorSessionId, workItems);
}

/** Accepted only while nothing happened in the task after the user accepted it. */
export function isCoordinatorTaskAccepted(
  session: Pick<SessionMeta, 'coordinatorTaskAcceptedAt'>,
  latestMessageAt: number
): boolean {
  const acceptedAt = session.coordinatorTaskAcceptedAt;
  return typeof acceptedAt === 'number' && acceptedAt >= latestMessageAt;
}

export function resolveOwnerSessionForPullRequest(
  row: Pick<ProjectBoardRow, 'session'> & Partial<Pick<ProjectBoardRow, 'members'>>,
  prUrl: string
): string {
  const target = prUrl.trim().toLowerCase();
  for (const member of row.members ?? []) {
    if (member.pullRequests.some((pr) => pr.url.trim().toLowerCase() === target)) {
      return member.session.id;
    }
  }
  return row.session?.id ?? '';
}

/**
 * Every work item the coordinator opened (wherever its member conversations run),
 * grouped by `workItemId` and bucketed by derived status. Single-conversation
 * tasks form implicit 1-member rows; multi-conversation tasks aggregate member
 * statuses, unread flags, and pull requests across repositories.
 */
export function buildProjectBoard(options: {
  sessions: readonly SessionMeta[];
  childSessionsByParent: Map<string, SessionMeta[]>;
  coordinatorSessionId: string | null;
  currentUserId: string | null | undefined;
  liveSessionStatuses: ReadonlyMap<string, SessionStatus>;
  sendStates: Readonly<Record<string, SessionSendState>>;
  workItems?: Readonly<Record<string, CoordinatorWorkItemDoc>> | null;
  /** Every session including archived ones, so accepted (archived) tasks keep their numbers. */
  numberingSessions?: readonly SessionMeta[];
  /** Include non-accepted archived tasks too (used by coordinator conversation history strips so archived tasks keep their title, number and state). */
  includeArchived?: boolean;
  /** Optional display names for machines and local projects so cross-project task cards identify where each task runs. */
  machineNamesById?: ReadonlyMap<string, string>;
  localProjectNamesByKey?: ReadonlyMap<string, string>;
}): ProjectBoard {
  const board: ProjectBoard = { needsYou: [], working: [], review: [], accepted: [] };
  const { coordinatorSessionId } = options;
  const normalizedWorkItems = options.workItems
    ? normalizeCoordinatorWorkItemsMap(options.workItems)
    : {};
  const taskNumbers = buildCoordinatorTaskNumbers(
    options.numberingSessions ?? options.sessions,
    coordinatorSessionId,
    normalizedWorkItems
  );

  const membersByWorkItem = new Map<string, ProjectBoardSessionMember[]>();

  for (const session of options.sessions) {
    if (!isSessionInMyScope(session, options.currentUserId)) continue;
    if (!isSessionOwnedByCoordinatorWorkItems(session, coordinatorSessionId, normalizedWorkItems)) {
      continue;
    }
    const workItemId = resolveEffectiveWorkItemId(session);
    const workItemDoc = normalizedWorkItems[workItemId];
    const isAcceptedArchive =
      Boolean(session.isArchived) &&
      (typeof session.coordinatorTaskAcceptedAt === 'number' ||
        typeof workItemDoc?.acceptedAt === 'number');
    if (session.isArchived && !isAcceptedArchive && !options.includeArchived) continue;
    const activity = getEffectiveSessionActivitySummary(
      session,
      options.childSessionsByParent,
      options.liveSessionStatuses
    );
    const sendState = options.sendStates[session.id] ?? null;
    const needsYou =
      sendState === 'failed' ||
      activity.isWaitingPermission ||
      typeof session.awaitingUserSince === 'number';
    const memberBucket: ProjectBoardBucket = session.isArchived
      ? 'accepted'
      : needsYou
        ? 'needsYou'
        : activity.isWorking || sendState === 'sending'
          ? 'working'
          : isCoordinatorTaskAccepted(session, activity.latestMessageAt)
            ? 'accepted'
            : 'review';
    const memberPullRequests = resolveOrderedSessionPullRequests(session);
    const list = membersByWorkItem.get(workItemId) ?? [];
    list.push({
      session,
      role: session.workItemRole?.trim() || null,
      bucket: memberBucket,
      isWorking: activity.isWorking,
      isWaitingPermission: activity.isWaitingPermission,
      hasUnreadMessages: activity.hasUnreadMessages,
      sendState,
      latestMessageAt: activity.latestMessageAt,
      pullRequests: memberPullRequests,
    });
    membersByWorkItem.set(workItemId, list);
  }

  for (const [workItemId, rawMembers] of membersByWorkItem) {
    const members = [...rawMembers].sort(
      (a, b) =>
        createdTime(a.session) - createdTime(b.session) || a.session.id.localeCompare(b.session.id)
    );
    const lead = members[0]!;
    const workItemDoc = normalizedWorkItems[workItemId];
    const latestMessageAt = Math.max(...members.map((m) => m.latestMessageAt));
    const isWorking = members.some((m) => m.isWorking);
    const isWaitingPermission = members.some((m) => m.isWaitingPermission);
    const hasUnreadMessages = members.some((m) => m.hasUnreadMessages);
    const sendState: SessionSendState | null = members.some((m) => m.sendState === 'failed')
      ? 'failed'
      : members.some((m) => m.sendState === 'sending')
        ? 'sending'
        : (lead.sendState ?? null);

    const { bucket, stage } = deriveCoordinatorWorkItemState({
      workItemDoc,
      memberBuckets: members.map((m) => m.bucket),
      latestMessageAt,
    });

    const pullRequests: SessionPullRequestView[] = [];
    const seenPrUrls = new Set<string>();
    for (const member of members) {
      for (const pr of member.pullRequests) {
        const key = pr.url.trim().toLowerCase();
        if (!key || seenPrUrls.has(key)) continue;
        seenPrUrls.add(key);
        pullRequests.push(pr);
      }
    }

    const workItemTitle =
      workItemDoc?.title?.trim() ||
      (members.length === 1
        ? lead.session.title?.trim() || null
        : lead.session.title?.trim() || null);

    board[bucket].push({
      workItemId,
      workItemTitle,
      stage,
      summary: workItemDoc?.summary?.trim() || null,
      progressNote: workItemDoc?.progressNote?.trim() || null,
      pendingAction: workItemDoc?.pendingAction?.trim() || null,
      isStandalone: false,
      collaborationMode: workItemDoc?.mode ?? 'delegated',
      externalRefs: workItemDoc?.externalRefs ?? [],
      members,
      session: lead.session,
      bucket,
      taskNumber: taskNumbers.get(workItemId) ?? taskNumbers.get(lead.session.id) ?? null,
      createdManually: false,
      isWorking,
      isWaitingPermission,
      hasUnreadMessages,
      sendState,
      latestMessageAt: Math.max(latestMessageAt, workItemDoc?.updatedAt ?? 0),
      pullRequest: pullRequests[0] ?? null,
      pullRequests,
      origin: resolveBotTaskOrigin(lead.session, {
        machineNamesById: options.machineNamesById,
        localProjectNamesByKey: options.localProjectNamesByKey,
      }),
    });
  }

  for (const [workItemId, workItemDoc] of Object.entries(normalizedWorkItems)) {
    if (membersByWorkItem.has(workItemId)) continue;
    if (typeof workItemDoc.archivedAt === 'number' && !options.includeArchived) continue;
    const latestMessageAt = Math.max(workItemDoc.updatedAt || 0, workItemDoc.createdAt || 0);
    const { bucket, stage } = deriveCoordinatorWorkItemState({
      workItemDoc,
      memberBuckets: [],
      latestMessageAt,
    });
    board[bucket].push({
      workItemId,
      workItemTitle: workItemDoc.title?.trim() || null,
      stage,
      summary: workItemDoc.summary?.trim() || null,
      progressNote: workItemDoc.progressNote?.trim() || null,
      pendingAction: workItemDoc.pendingAction?.trim() || null,
      isStandalone: true,
      collaborationMode: workItemDoc.mode ?? 'delegated',
      externalRefs: workItemDoc.externalRefs ?? [],
      members: [],
      session: null,
      bucket,
      taskNumber: taskNumbers.get(workItemId) ?? null,
      createdManually: false,
      isWorking: stage === 'working',
      isWaitingPermission: false,
      hasUnreadMessages: false,
      sendState: null,
      latestMessageAt,
      pullRequest: null,
      pullRequests: [],
    });
  }

  for (const bucket of PROJECT_BOARD_BUCKETS) {
    board[bucket].sort((a, b) => b.latestMessageAt - a.latestMessageAt);
  }
  return board;
}
