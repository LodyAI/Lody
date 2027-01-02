import {
  deriveBotWorkItemState,
  extractLinkedSessionIdsFromText,
  hasFailedLatestTurn,
  isBotSession,
  isChildSessionInBotScope,
  isSessionOwnedByBotWorkItems,
  normalizeBotWorkItemsMap,
  resolveEffectiveWorkItemId,
  resolveSessionPrimaryPullRequest,
  resolveSessionPullRequestViews,
  type BotChildSessionScope,
  type BotId,
  type BotCollaborationMode,
  type BotExternalRef,
  type BotWorkItemDoc,
  type BotWorkItemStage,
  type ConnectorPluginId,
  type OperationCompletionContent,
  type SessionId,
  type SessionMeta,
  type SessionPullRequestView,
  type SessionStatus,
} from '@lody/shared';
import { parseHistoryItemsForRender } from '@/components/ai-gui/build-chat-stream-items';
import type { SessionSendState } from '@/lib/session-send-status';
import { loadedStart, type ConversationView } from '@/lib/conversation-view';
import {
  getEffectiveSessionLastMessageAt,
  sessionHasUnreadMessages,
} from '@/lib/session-read-receipt';
import { getEffectiveSessionActivitySummary } from '@/components/sessions/session-list-rows';
import {
  buildNestedSessionTree,
  buildSidebarParentLookup,
  resolveSidebarLogicalParentRowId,
  type NestedSessionTreeNode,
  type SidebarParentLookup,
} from '@/lib/session-opened-by-tree';

/**
 * Where a Bot-dispatched task runs: a local project folder on a machine, a
 * GitHub repository worktree, or a plain chat session on a machine.
 */
type BotTaskOrigin = {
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
    const projectName = options?.localProjectNamesByKey?.get(key)?.trim();
    if (projectName) return { kind: 'local', label: projectName, detail: machineName };
    // An opaque local project ID is not a useful substitute for a folder name.
    return machineName ? { kind: 'machine', label: machineName } : null;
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

function isBotTaskSessionOwned(
  session: SessionMeta,
  options: {
    botSessionId: string | null;
    botId?: BotId | null;
    hostedSessionIds?: ReadonlySet<string>;
    workItems?: Readonly<Record<string, BotWorkItemDoc>> | null;
  }
): boolean {
  return (
    (Boolean(options.hostedSessionIds?.has(session.id)) && !isBotSession(session)) ||
    isSessionOwnedByBotWorkItems(session, options.botSessionId, options.workItems, options.botId)
  );
}

function isBotTaskSessionNeedsYou(
  session: Pick<SessionMeta, 'awaitingUserSince'>,
  activity: { isWaitingPermission: boolean },
  sendState: SessionSendState | null
): boolean {
  return (
    sendState === 'failed' ||
    activity.isWaitingPermission ||
    typeof session.awaitingUserSince === 'number'
  );
}

/** Count of active Bot child tasks currently waiting on the user's attention. */
export function collectBotNeedsYouTaskSessionIds(options: {
  sessions: readonly SessionMeta[];
  childSessionsByParent: Map<string, SessionMeta[]>;
  botSessionId: string | null;
  botId?: BotId | null;
  hostedSessionIds?: ReadonlySet<string>;
  workItems?: Readonly<Record<string, BotWorkItemDoc>> | null;
  sessionScope: BotChildSessionScope;
  liveSessionStatuses: ReadonlyMap<string, SessionStatus>;
  sendStates: Readonly<Record<string, SessionSendState>>;
}): string[] {
  const { botSessionId, botId, workItems } = options;
  if (!botSessionId && !botId) return [];
  const normalizedWorkItems = workItems ? normalizeBotWorkItemsMap(workItems) : undefined;
  const ids: string[] = [];
  for (const session of options.sessions) {
    if (session.isArchived) continue;
    if (!isChildSessionInBotScope(session, options.sessionScope)) continue;
    if (
      !isBotTaskSessionOwned(session, {
        botSessionId,
        botId,
        hostedSessionIds: options.hostedSessionIds,
        workItems: normalizedWorkItems,
      })
    ) {
      continue;
    }
    const activity = getEffectiveSessionActivitySummary(
      session,
      options.childSessionsByParent,
      options.liveSessionStatuses
    );
    const workItemId = resolveEffectiveWorkItemId(session);
    if (
      isSessionBackedWorkItemIgnored(normalizedWorkItems?.[workItemId], activity.latestMessageAt)
    ) {
      continue;
    }
    const sendState = options.sendStates[session.id] ?? null;
    if (isBotTaskSessionNeedsYou(session, activity, sendState)) {
      ids.push(session.id);
    }
  }
  return ids;
}

export function countBotNeedsYouTasks(options: {
  sessions: readonly SessionMeta[];
  childSessionsByParent: Map<string, SessionMeta[]>;
  botSessionId: string | null;
  botId?: BotId | null;
  hostedSessionIds?: ReadonlySet<string>;
  workItems?: Readonly<Record<string, BotWorkItemDoc>> | null;
  sessionScope: BotChildSessionScope;
  liveSessionStatuses: ReadonlyMap<string, SessionStatus>;
  sendStates: Readonly<Record<string, SessionSendState>>;
}): number {
  return collectBotNeedsYouTaskSessionIds(options).length;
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

export function isSafeExternalUrl(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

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
export type BotTaskBoardBucket = 'needsYou' | 'working' | 'review' | 'accepted';
export const BOT_TASK_BOARD_BUCKETS: readonly BotTaskBoardBucket[] = [
  'needsYou',
  'working',
  'review',
  'accepted',
];

export type BotTaskBoardSessionMember = {
  session: SessionMeta;
  role: string | null;
  bucket: BotTaskBoardBucket;
  isWorking: boolean;
  isWaitingPermission: boolean;
  hasUnreadMessages: boolean;
  hasFailedTurn?: boolean;
  /** The Sidebar's failed mark: {@link hasFailedTurn} until the user has seen it. */
  hasUnseenFailedTurn?: boolean;
  sendState: SessionSendState | null;
  liveStatus?: SessionStatus | null;
  origin?: BotTaskOrigin | null;
  latestMessageAt: number;
  /** The board conversation this one nests under, by the Sidebar's parent rule. */
  logicalParentId?: string | null;
  pullRequests: readonly SessionPullRequestView[];
};

export type BotTaskBoardRow = {
  workItemId: string;
  /** The task whose conversation every member of this one belongs under. */
  parentWorkItemId?: string | null;
  /** The user's own conversation that this Bot follows; it also stays in the Session list. */
  isHandedOver?: boolean;
  workItemTitle: string | null;
  stage: BotWorkItemStage;
  summary: string | null;
  progressNote: string | null;
  pendingAction: string | null;
  isStandalone: boolean;
  collaborationMode: BotCollaborationMode;
  externalRefs: readonly BotExternalRef[];
  members: readonly BotTaskBoardSessionMember[];
  session: SessionMeta | null;
  bucket: BotTaskBoardBucket;
  isIgnored?: boolean;
  isWorking: boolean;
  isWaitingPermission: boolean;
  hasUnreadMessages: boolean;
  hasFailedTurn?: boolean;
  sendState: SessionSendState | null;
  liveStatus?: SessionStatus | null;
  latestMessageAt: number;
  pullRequest: SessionPullRequestView | null;
  pullRequests: readonly SessionPullRequestView[];
  /** Cross-project / cross-machine origin of the lead task session, if any. */
  origin?: BotTaskOrigin | null;
  /** Isolated background context session executing this WorkItem, if trigger-originated. */
  contextSessionId?: SessionId | null;
  /** Connector plugin that triggered this WorkItem, if any. */
  triggerPluginId?: ConnectorPluginId | null;
};

export type BotTaskConversationContext = {
  /** Concise plain-text excerpt of the latest Bot message or child completion output. */
  readonly latestText?: string;
  /** Visible Bot conversation turn ID suitable for `onJumpToMessage(turnId)`. */
  readonly turnId?: string;
  /** True when the latest excerpt came from a failed child operation completion. */
  readonly isError?: boolean;
};

const MAX_HYDRATED_CONTEXT_TURNS = 120;

export function formatBotTaskPreviewText(raw: string | null | undefined, maxChars = 220): string {
  if (!raw) return '';
  const plain = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/[*~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return '';
  if (plain.length <= maxChars) return plain;
  return `${plain.slice(0, maxChars - 1).trimEnd()}…`;
}

function recordContextEntry(
  map: Map<string, { latestText?: string; turnId?: string; isError?: boolean }>,
  key: string | null | undefined,
  update: { latestText?: string; turnId?: string; isError?: boolean }
): void {
  const trimmedKey = key?.trim();
  if (!trimmedKey) return;
  const existing = map.get(trimmedKey) ?? {};
  const nextLatestText = existing.latestText || update.latestText;
  const nextTurnId = existing.turnId || update.turnId;
  const nextIsError =
    existing.latestText !== undefined ? existing.isError : (update.isError ?? existing.isError);
  if (
    nextLatestText !== existing.latestText ||
    nextTurnId !== existing.turnId ||
    nextIsError !== existing.isError
  ) {
    map.set(trimmedKey, {
      ...(nextLatestText ? { latestText: nextLatestText } : {}),
      ...(nextTurnId ? { turnId: nextTurnId } : {}),
      ...(nextIsError ? { isError: true } : {}),
    });
  }
}

function extractOperationCompletionPreviews(
  entry: OperationCompletionContent,
  map: Map<string, { latestText?: string; turnId?: string; isError?: boolean }>
): void {
  const completion = entry.completion;
  const items =
    completion.type === 'result'
      ? completion.value.items
      : completion.type === 'cancelled'
        ? (completion.partial?.items ?? [])
        : [];
  for (let idx = items.length - 1; idx >= 0; idx -= 1) {
    const item = items[idx]!;
    const sessionId = item.target?.sessionId;
    if (!sessionId) continue;
    if (item.status === 'succeeded' && 'output' in item && item.output?.text) {
      const text = formatBotTaskPreviewText(item.output.text);
      if (text) recordContextEntry(map, sessionId, { latestText: text });
    } else if (item.status === 'failed' && item.error?.message) {
      const text = formatBotTaskPreviewText(item.error.message);
      if (text) recordContextEntry(map, sessionId, { latestText: text, isError: true });
    }
  }
}

/**
 * Extracts per-task / per-session latest message previews and visible jump targets
 * from already-hydrated Bot conversation turns without forcing extra hydration.
 */
export function extractBotTaskLatestContext(
  conversationView: ConversationView | null | undefined
): ReadonlyMap<string, BotTaskConversationContext> {
  const result = new Map<string, { latestText?: string; turnId?: string; isError?: boolean }>();
  if (!conversationView || conversationView.turnCount <= 0) return result;
  const start = Math.max(
    loadedStart(conversationView),
    conversationView.turnCount - MAX_HYDRATED_CONTEXT_TURNS
  );
  for (let i = conversationView.turnCount - 1; i >= start; i -= 1) {
    const turn = conversationView.turn(i);
    if (!turn) continue;
    const parsedItems = parseHistoryItemsForRender(turn.items);
    for (let j = parsedItems.length - 1; j >= 0; j -= 1) {
      const item = parsedItems[j]!;
      if (item.type === 'bot_message') {
        const keys = new Set<string>();
        const cardWorkItemId = item.card?.workItemId?.trim();
        if (cardWorkItemId) keys.add(cardWorkItemId);
        for (const id of item.linkedSessionIds ?? []) {
          if (id) keys.add(id);
        }
        if (item.body) {
          for (const id of extractLinkedSessionIdsFromText(item.body)) keys.add(id);
        }
        if (item.card?.summary) {
          for (const id of extractLinkedSessionIdsFromText(item.card.summary)) keys.add(id);
        }
        if (keys.size === 0) continue;
        const previewText =
          formatBotTaskPreviewText(item.card?.summary) ||
          formatBotTaskPreviewText(item.body) ||
          formatBotTaskPreviewText(item.card?.title);
        for (const key of keys) {
          recordContextEntry(result, key, {
            ...(previewText ? { latestText: previewText } : {}),
            turnId: turn.id,
          });
        }
      } else if (item.type === 'operation_completion') {
        extractOperationCompletionPreviews(item, result);
      } else if (item.type === 'operation_completion_batch') {
        const members = item.members ?? [];
        for (let m = members.length - 1; m >= 0; m -= 1) {
          extractOperationCompletionPreviews(members[m]!, result);
        }
      } else if (item.type === 'operation_progress') {
        for (const progressItem of item.items) {
          const sessionId = progressItem.target?.sessionId;
          if (sessionId) {
            recordContextEntry(result, sessionId, { turnId: turn.id });
          }
        }
      }
    }
  }
  return result;
}

export function resolveBotTaskConversationContext(
  row: Pick<BotTaskBoardRow, 'workItemId' | 'members' | 'contextSessionId'>,
  contextByKey: ReadonlyMap<string, BotTaskConversationContext> | null | undefined
): BotTaskConversationContext | null {
  if (!contextByKey || contextByKey.size === 0) return null;
  const membersByRecency = [...row.members].sort((a, b) => b.latestMessageAt - a.latestMessageAt);
  const candidateKeys: string[] = [
    row.workItemId,
    ...membersByRecency.map((member) => member.session.id),
    ...(row.contextSessionId ? [row.contextSessionId] : []),
  ];
  let latestText: string | undefined;
  let turnId: string | undefined;
  let isError: boolean | undefined;
  for (const key of candidateKeys) {
    const entry = contextByKey.get(key);
    if (!entry) continue;
    if (!latestText && entry.latestText) {
      latestText = entry.latestText;
      isError = entry.isError;
    }
    if (!turnId && entry.turnId) {
      turnId = entry.turnId;
    }
    if (latestText && turnId) break;
  }
  if (!latestText && !turnId) return null;
  return {
    ...(latestText ? { latestText } : {}),
    ...(turnId ? { turnId } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

type BotTaskBoardPullRequestSummary = {
  readonly total: number;
  readonly mergeable: number;
  readonly merged: number;
  readonly failingCi: number;
  readonly pendingCi: number;
  readonly conflicts: number;
  readonly draft: number;
  readonly open: number;
};

export function summarizeBotTaskBoardPullRequests(
  pullRequests: readonly SessionPullRequestView[]
): BotTaskBoardPullRequestSummary {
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

export type BotTaskBoard = Record<BotTaskBoardBucket, BotTaskBoardRow[]> & {
  ignored: BotTaskBoardRow[];
};

function isSessionBackedWorkItemIgnored(
  workItemDoc: BotWorkItemDoc | undefined,
  latestMessageAt: number
): boolean {
  return typeof workItemDoc?.archivedAt === 'number' && workItemDoc.archivedAt >= latestMessageAt;
}

/** Accepted only while nothing happened in the task after the user or Bot settled it. */
function isBotTaskAccepted(
  session: Pick<SessionMeta, 'botTaskAcceptedAt' | 'settledAt'>,
  latestMessageAt: number
): boolean {
  const acceptedAt = Math.max(
    typeof session.botTaskAcceptedAt === 'number' ? session.botTaskAcceptedAt : -Infinity,
    typeof session.settledAt === 'number' ? session.settledAt : -Infinity
  );
  return Number.isFinite(acceptedAt) && acceptedAt >= latestMessageAt;
}

export function resolveOwnerSessionForPullRequest(
  row: Pick<BotTaskBoardRow, 'session'> & Partial<Pick<BotTaskBoardRow, 'members'>>,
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
export function buildBotTaskBoard(options: {
  sessions: readonly SessionMeta[];
  childSessionsByParent: Map<string, SessionMeta[]>;
  coordinatorSessionId: string | null;
  botId?: BotId | null;
  /** Conversations placed with `botId` by `resolveBotHostedSessions`: also lists what its tasks opened. */
  hostedSessionIds?: ReadonlySet<string>;
  sessionScope: BotChildSessionScope;
  liveSessionStatuses: ReadonlyMap<string, SessionStatus>;
  sendStates: Readonly<Record<string, SessionSendState>>;
  workItems?: Readonly<Record<string, BotWorkItemDoc>> | null;
  /** Include non-accepted archived tasks too (used by coordinator conversation history strips so archived tasks keep their title and state). */
  includeArchived?: boolean;
  /** Optional display names for machines and local projects so cross-project task cards identify where each task runs. */
  machineNamesById?: ReadonlyMap<string, string>;
  localProjectNamesByKey?: ReadonlyMap<string, string>;
  /** Every known conversation, archived ones and Tabs included. Defaults to `sessions`. */
  parentLookup?: SidebarParentLookup;
}): BotTaskBoard {
  const board: BotTaskBoard = { needsYou: [], working: [], review: [], accepted: [], ignored: [] };
  const { coordinatorSessionId, botId } = options;
  const normalizedWorkItems = options.workItems ? normalizeBotWorkItemsMap(options.workItems) : {};

  const membersByWorkItem = new Map<string, BotTaskBoardSessionMember[]>();

  for (const session of options.sessions) {
    if (!isChildSessionInBotScope(session, options.sessionScope)) continue;
    if (
      !isBotTaskSessionOwned(session, {
        botSessionId: coordinatorSessionId,
        botId,
        hostedSessionIds: options.hostedSessionIds,
        workItems: normalizedWorkItems,
      })
    ) {
      continue;
    }
    const workItemId = resolveEffectiveWorkItemId(session);
    const workItemDoc = normalizedWorkItems[workItemId];
    const isAcceptedArchive =
      Boolean(session.isArchived) &&
      (typeof session.botTaskAcceptedAt === 'number' ||
        typeof session.settledAt === 'number' ||
        typeof workItemDoc?.acceptedAt === 'number');
    if (session.isArchived && !isAcceptedArchive && !options.includeArchived) continue;
    const activity = getEffectiveSessionActivitySummary(
      session,
      options.childSessionsByParent,
      options.liveSessionStatuses
    );
    const sendState = options.sendStates[session.id] ?? null;
    const needsYou = isBotTaskSessionNeedsYou(session, activity, sendState);
    const memberBucket: BotTaskBoardBucket = session.isArchived
      ? 'accepted'
      : needsYou
        ? 'needsYou'
        : activity.isWorking || sendState === 'sending'
          ? 'working'
          : isBotTaskAccepted(session, activity.latestMessageAt)
            ? 'accepted'
            : 'review';
    const memberPullRequests = resolveOrderedSessionPullRequests(session);
    const liveStatus = options.liveSessionStatuses.get(session.id) ?? null;
    const memberOrigin = resolveBotTaskOrigin(session, {
      machineNamesById: options.machineNamesById,
      localProjectNamesByKey: options.localProjectNamesByKey,
    });
    const list = membersByWorkItem.get(workItemId) ?? [];
    list.push({
      session,
      role: session.workItemRole?.trim() || null,
      bucket: memberBucket,
      isWorking: activity.isWorking,
      isWaitingPermission: activity.isWaitingPermission,
      hasUnreadMessages: activity.hasUnreadMessages,
      hasFailedTurn: hasFailedLatestTurn(session),
      hasUnseenFailedTurn: activity.hasFailedTurn,
      sendState,
      liveStatus,
      origin: memberOrigin,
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
    const hasFailedTurn = members.some((m) => m.hasFailedTurn);
    const sendState: SessionSendState | null = members.some((m) => m.sendState === 'failed')
      ? 'failed'
      : members.some((m) => m.sendState === 'sending')
        ? 'sending'
        : (lead.sendState ?? null);
    const liveStatus =
      members.find((m) => m.isWaitingPermission)?.liveStatus ??
      members.find((m) => m.isWorking)?.liveStatus ??
      lead.liveStatus ??
      null;

    const { bucket, stage } = deriveBotWorkItemState({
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

    const workItemTitle = workItemDoc?.title?.trim() || lead.session.title?.trim() || null;
    const isHandedOver =
      options.hostedSessionIds !== undefined && !options.hostedSessionIds.has(lead.session.id);
    const isIgnored =
      bucket === 'needsYou' && isSessionBackedWorkItemIgnored(workItemDoc, latestMessageAt);
    const targetList = isIgnored ? board.ignored : board[bucket];

    targetList.push({
      workItemId,
      ...(isHandedOver ? { isHandedOver } : {}),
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
      ...(isIgnored ? { isIgnored: true } : {}),
      isWorking,
      isWaitingPermission,
      hasUnreadMessages,
      hasFailedTurn,
      sendState,
      liveStatus,
      latestMessageAt: Math.max(latestMessageAt, workItemDoc?.updatedAt ?? 0),
      pullRequest: pullRequests[0] ?? null,
      pullRequests,
      origin: lead.origin ?? null,
    });
  }

  for (const [workItemId, workItemDoc] of Object.entries(normalizedWorkItems)) {
    if (membersByWorkItem.has(workItemId)) continue;
    const isIgnored = typeof workItemDoc.archivedAt === 'number';
    const latestMessageAt = Math.max(workItemDoc.updatedAt || 0, workItemDoc.createdAt || 0);
    const { bucket, stage } = deriveBotWorkItemState({
      workItemDoc,
      memberBuckets: [],
      latestMessageAt,
    });
    const targetList = isIgnored ? board.ignored : board[bucket];
    targetList.push({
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
      ...(isIgnored ? { isIgnored: true } : {}),
      isWorking: stage === 'working',
      isWaitingPermission: false,
      hasUnreadMessages: false,
      sendState: null,
      latestMessageAt,
      pullRequest: null,
      pullRequests: [],
      contextSessionId: workItemDoc.contextSessionId ?? null,
      triggerPluginId: workItemDoc.pluginId ?? null,
    });
  }

  linkTaskParents(board, options.parentLookup ?? buildSidebarParentLookup(options.sessions));

  for (const bucket of BOT_TASK_BOARD_BUCKETS) {
    board[bucket].sort((a, b) => b.latestMessageAt - a.latestMessageAt);
  }
  board.ignored.sort((a, b) => b.latestMessageAt - a.latestMessageAt);
  return board;
}

/** Finished and ignored tasks are listed apart, as the Sidebar lists settled ones. */
const taskShelf = (row: BotTaskBoardRow): 'open' | 'accepted' | 'ignored' =>
  row.isIgnored ? 'ignored' : row.bucket === 'accepted' ? 'accepted' : 'open';

/**
 * Records where each task nests. Relations are the Sidebar's: a detached
 * conversation has no parent, a reparented one follows its new parent, a Tab
 * stands for its owner and an archived ancestor is passed over. Only a parent on
 * the same shelf counts.
 *
 * A task that groups several conversations nests only when all of them belong
 * under one other task; otherwise the grouping the Bot chose stays top level.
 */
function linkTaskParents(board: BotTaskBoard, lookup: SidebarParentLookup): void {
  const rows = [...BOT_TASK_BOARD_BUCKETS.flatMap((bucket) => board[bucket]), ...board.ignored];
  const rowBySessionId = new Map<string, BotTaskBoardRow>();
  for (const row of rows) {
    for (const member of row.members) rowBySessionId.set(member.session.id, row);
  }
  for (const row of rows) {
    const parents = new Set<BotTaskBoardRow | null>();
    for (const member of row.members) {
      const parentId = resolveSidebarLogicalParentRowId(member.session, lookup, (ancestor) => {
        const ancestorRow = rowBySessionId.get(ancestor.id);
        return ancestorRow ? taskShelf(ancestorRow) === taskShelf(row) : !ancestor.isArchived;
      });
      const parentRow = parentId ? (rowBySessionId.get(parentId) ?? null) : null;
      member.logicalParentId = parentRow ? parentId : null;
      if (parentRow !== row) parents.add(parentRow);
    }
    row.parentWorkItemId = parents.size === 1 ? ([...parents][0]?.workItemId ?? null) : null;
  }
}

export type BotTaskTreeNode = NestedSessionTreeNode<BotTaskBoardRow>;
export type BotTaskBoardSections = Record<BotTaskBoardBucket | 'ignored', BotTaskTreeNode[]>;

/** Keeps the title readable in a side panel; deeper tasks join the last level. */
const MAX_TASK_TREE_DEPTH = 4;

export function flattenBotTaskTree(nodes: readonly BotTaskTreeNode[]): BotTaskBoardRow[] {
  return nodes.flatMap((node) => [node.item, ...flattenBotTaskTree(node.children)]);
}

/**
 * The board as trees. A tree stands in the section of its most urgent task, the
 * way one task already stands in the section of its most urgent conversation, so
 * nesting never hides a request or running work in a calmer section. Each row
 * keeps its own `bucket`, which alone decides whether it can be accepted.
 */
export function buildBotTaskBoardSections(board: BotTaskBoard): BotTaskBoardSections {
  const toTrees = (rows: readonly BotTaskBoardRow[]) =>
    buildNestedSessionTree(
      [...rows].sort((a, b) => b.latestMessageAt - a.latestMessageAt),
      {
        getId: (row) => row.workItemId,
        getParentId: (row) => row.parentWorkItemId,
        rank: (row) => row.latestMessageAt,
        maxDepth: MAX_TASK_TREE_DEPTH,
      }
    );
  const sections: BotTaskBoardSections = {
    needsYou: [],
    working: [],
    review: [],
    accepted: toTrees(board.accepted),
    ignored: toTrees(board.ignored),
  };
  for (const tree of toTrees([...board.needsYou, ...board.working, ...board.review])) {
    const buckets = new Set(flattenBotTaskTree([tree]).map((row) => row.bucket));
    sections[BOT_TASK_BOARD_BUCKETS.find((bucket) => buckets.has(bucket))!].push(tree);
  }
  return sections;
}

/** The conversations grouped in one task, parents before what they opened. */
export function buildBotTaskMemberTree(
  members: readonly BotTaskBoardSessionMember[]
): { member: BotTaskBoardSessionMember; depth: number }[] {
  const flatten = (
    nodes: readonly NestedSessionTreeNode<BotTaskBoardSessionMember>[],
    depth: number
  ): { member: BotTaskBoardSessionMember; depth: number }[] =>
    nodes.flatMap((node) => [{ member: node.item, depth }, ...flatten(node.children, depth + 1)]);
  return flatten(
    buildNestedSessionTree(members, {
      getId: (member) => member.session.id,
      getParentId: (member) => member.logicalParentId,
      // Members keep the order they joined the task.
      rank: () => 0,
      maxDepth: MAX_TASK_TREE_DEPTH,
    }),
    0
  );
}
