import {
  isSessionInMyScope,
  isSessionInTaskMachineFilter,
  isSessionInTaskOwnerFilter,
} from '@/lib/session-visibility';
import { sessionHasUnreadMessages } from '@/lib/session-read-receipt';
import {
  getServerNow,
  hasUnseenFailedLatestTurn,
  isAttachedConversation,
  isBotSession,
  resolveSessionEffectiveUnreadAt,
  resolveSessionPrimaryPullRequest,
} from '@lody/shared';
import type {
  LocalProjectHistoryProvider,
  MachineId,
  PrDisplayStatus,
  SessionId,
  SessionPullRequestCiState,
  SessionPullRequestReadiness,
  SessionMeta,
  SessionStatus,
} from '@lody/shared';
import { resolveSessionHistoryBackendKind } from '@lody/shared';
import type { SessionListRow, SessionListRowOwner } from '@/components/session-list';
import { resolveSessionRepoIdentity } from '@/lib/session-repo';
import { getLineChangeDeltaForScope, type LineChangeScope } from '@/lib/file-change-category';
import {
  buildSidebarParentLookup,
  placeOpenedSessionsWithOpeners,
  resolveSidebarLogicalParentRowId,
  resolveSidebarOpenerProvenanceRootId,
  resolveSidebarRowParentId,
  type SidebarParentLookup,
} from '@/lib/session-opened-by-tree';
export { resolveSidebarLogicalParentRowId, resolveSidebarOpenerProvenanceRootId };

export type SessionListScope = 'my' | 'team';

/** Unavailable local-project history has no project section; keep it in Chats. */
export function selectSidebarTaskSessions(
  sessions: SessionMeta[],
  visibleLocalProjects: { has(key: string): boolean },
  workspaceHistoryReadable = false
): SessionMeta[] {
  return sessions.filter(
    (session) =>
      !isBotSession(session) &&
      (session.project?.kind !== 'local' ||
        session.projectRun !== undefined ||
        (workspaceHistoryReadable &&
          !visibleLocalProjects.has(`${session.machineId}:${session.project.localProjectId}`)))
  );
}

export type WorkspaceMember = {
  userId: string;
  user?: {
    name?: string | null;
    image?: string | null;
  } | null;
};

export type BuildSessionListRowsOptions = {
  scope: SessionListScope;
  /** Team scope only: the owners whose tasks to list; omitted or `null` lists every owner. */
  ownerIds?: ReadonlySet<string> | null;
  /** Machines whose tasks to list; omitted or `null` lists every machine. */
  machineIds?: ReadonlySet<string> | null;
  currentUserId: string | null | undefined;
  defaultTitle: string;
  /** Set of online machine IDs - sessions with machines not in this set are considered offline */
  onlineMachineIds?: ReadonlySet<MachineId>;
  /** Workspace members for resolving owner info (used in team scope) */
  members?: WorkspaceMember[];
  lineChangeScope?: LineChangeScope;
  liveSessionStatuses?: ReadonlyMap<string, SessionStatus>;
  nowMs?: number;
  /**
   * Precise opener id → sidebar row id to nest under. The sidebar already
   * memoizes one over the same `allSessions` for its other lists and the
   * keyboard nav model; pass it in rather than indexing every session twice.
   * Omitted callers get one built here from `allSessions`.
   */
  resolveOpenerRowId?: (openerSessionId: string | null | undefined) => string | null;
  /**
   * Relation records the parent rule walks (Tabs to owners, archived ancestors
   * passed over). Omitted callers get one built from `allSessions`.
   */
  parentLookup?: SidebarParentLookup;
};

function normalizeString(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseTimestamp(value: number | string | Date | null | undefined): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const asNumber = Number(trimmed);
  if (Number.isFinite(asNumber)) return asNumber;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Group non-archived child sessions by their parentSessionId. Used to roll up
 * sub-session timestamps (and status) into the parent that the sidebar shows.
 */
export function buildChildSessionsByParent(
  allSessions: SessionMeta[] | undefined
): Map<string, SessionMeta[]> {
  const map = new Map<string, SessionMeta[]>();
  if (!allSessions) return map;
  for (const s of allSessions) {
    if (s.parentSessionId && !s.isArchived) {
      const existing = map.get(s.parentSessionId);
      if (existing) existing.push(s);
      else map.set(s.parentSessionId, [s]);
    }
  }
  return map;
}

/**
 * Resolves a PRECISE opener id (`SessionMeta.openedBySessionId`) to the session
 * whose sidebar ROW should host the nested indentation.
 *
 * An agent running inside a child Tab Session (`parentSessionId` set) can call
 * `lody_session_create`, and the created independent Session then records that
 * child Tab as its opener. Child Tabs are deliberately absent from every sidebar
 * list (`sessionListAtom` filters `parentSessionId`), so the precise opener has
 * no row to nest under and the Session would fall back to top-level — visually
 * detached from the work that spawned it.
 *
 * So nesting walks UP the `parentSessionId` chain to the root Session, which is
 * the one the sidebar actually renders. This is presentation only: the precise
 * `openedBySessionId` is never rewritten. Navigation pairs this root result
 * with that precise id, so "Go to Opener Session" and the Session's "Opened
 * by" entry open the root route and restore the exact child Tab.
 *
 * Returns the opener id unchanged when it is already a root, or when the session
 * cache has no entry for it — an unknown opener still resolves to itself, so the
 * tree's existing orphan fallback decides what happens.
 */
export function resolveSidebarOpenerRowId(
  openerSessionId: string | null | undefined,
  sessionsById: ReadonlyMap<string, SessionMeta>
): string | null {
  const openerId = normalizeString(openerSessionId);
  if (!openerId) return null;
  let current = openerId;
  const seen = new Set<string>([current]);
  for (;;) {
    const meta = sessionsById.get(current);
    const parentId = normalizeString(meta?.parentSessionId);
    // No parent (or the parent is unknown / already visited) → this is the row.
    if (!parentId || seen.has(parentId)) return current;
    seen.add(parentId);
    current = parentId;
  }
}

/**
 * Index every known session by id so {@link resolveSidebarOpenerRowId} can walk
 * the `parentSessionId` chain. Callers pass the FULL active-session list
 * (children included) — the child Tabs are exactly what the sidebar rows omit.
 */
export function buildSessionMetaById(
  allSessions: SessionMeta[] | undefined
): Map<string, SessionMeta> {
  const map = new Map<string, SessionMeta>();
  if (!allSessions) return map;
  for (const session of allSessions) map.set(session.id, session);
  return map;
}

/**
 * Ready-made resolver: precise opener id → sidebar row id to nest under.
 * Shared by every sidebar list so they agree on where a Session lands.
 */
export function buildSidebarOpenerRowResolver(
  allSessions: SessionMeta[] | undefined
): (openerSessionId: string | null | undefined) => string | null {
  const sessionsById = buildSessionMetaById(allSessions);
  return (openerSessionId) => resolveSidebarOpenerRowId(openerSessionId, sessionsById);
}

/**
 * Effective "last activity" timestamp for a session as it appears in the sidebar:
 * the max of the session's own `lastMessageAt` and every child's `lastMessageAt`.
 * Falls back to the session's `createdAt` when nothing has been recorded yet.
 *
 * Returns a numeric timestamp suitable for both sorting and feeding into the
 * relative-time formatters (which accept `number | string | Date`).
 */
export function getEffectiveLatestMessageAt(
  session: SessionMeta,
  childSessionsByParent?: Map<string, SessionMeta[]>,
  _nowMs: number = getServerNow()
): number {
  let maxMs = parseTimestamp(session.lastMessageAt) ?? parseTimestamp(session.createdAt) ?? 0;
  const children = childSessionsByParent?.get(session.id);
  if (children) {
    for (const child of children) {
      const childMs = parseTimestamp(child.lastMessageAt) ?? parseTimestamp(child.createdAt) ?? 0;
      if (childMs > maxMs) maxMs = childMs;
    }
  }
  return maxMs;
}

export type EffectiveSessionActivitySummary = {
  isWorking: boolean;
  isWaitingPermission: boolean;
  hasUnreadMessages: boolean;
  /** The latest turn of the session or one of its child Tabs ended in failure. */
  hasFailedTurn: boolean;
  latestMessageAt: number;
};

export function getEffectiveSessionActivitySummary(
  session: SessionMeta,
  childSessionsByParent?: ReadonlyMap<string, readonly SessionMeta[]>,
  liveSessionStatuses?: ReadonlyMap<string, SessionStatus>,
  nowMs: number = getServerNow()
): EffectiveSessionActivitySummary {
  const liveStatus = liveSessionStatuses?.get(session.id);
  // Sidebar working state is live presence only. A goal may remain active while
  // quiescent, and meta dispatch pointers can be stale in this client — deriving
  // a spinner from either shows sessions as working long after the prompt finished.
  let isWorking = liveStatus != null;
  let isWaitingPermission = liveStatus?.type === 'requestPermission';
  let hasUnreadMessages = sessionHasUnreadMessages(session, nowMs);
  let hasFailedTurn = hasUnseenFailedLatestTurn(session);
  let latestMessageAt =
    parseTimestamp(session.lastMessageAt) ?? parseTimestamp(session.createdAt) ?? 0;

  const children = childSessionsByParent?.get(session.id);
  if (children) {
    for (const child of children) {
      const childLiveStatus = liveSessionStatuses?.get(child.id);
      if (!isWorking && childLiveStatus != null) {
        isWorking = true;
      }
      if (!isWaitingPermission && childLiveStatus?.type === 'requestPermission') {
        isWaitingPermission = true;
      }
      if (!hasUnreadMessages && sessionHasUnreadMessages(child, nowMs)) {
        hasUnreadMessages = true;
      }
      if (!hasFailedTurn && hasUnseenFailedLatestTurn(child)) {
        hasFailedTurn = true;
      }
      const childMs = parseTimestamp(child.lastMessageAt) ?? parseTimestamp(child.createdAt) ?? 0;
      if (childMs > latestMessageAt) {
        latestMessageAt = childMs;
      }
    }
  }

  return {
    isWorking,
    isWaitingPermission,
    hasUnreadMessages: !isAttachedConversation(session) && hasUnreadMessages,
    hasFailedTurn,
    latestMessageAt,
  };
}

export type SidebarMarkReadTarget = {
  sessionId: SessionId;
  lastMessageAt: number | null;
};

function resolveSessionReadWatermark(session: SessionMeta, _nowMs: number): number | null {
  return resolveSessionEffectiveUnreadAt({
    lastMessageAt: parseTimestamp(session.lastMessageAt),
    unreadMessageAt:
      session.unreadMessageAt === null
        ? null
        : session.unreadMessageAt === undefined
          ? undefined
          : (parseTimestamp(session.unreadMessageAt) ?? undefined),
  });
}

/**
 * Builds per-row read-receipt chains for "Mark all as read" across every
 * sidebar organize mode (Chats, Repositories, Project groups, Local
 * Projects, Pinned, Updated, and Status).
 *
 * Each returned chain belongs to one unread sidebar row, ordering any unread
 * open child Tabs before the root Session so sequential execution within a
 * chain clears child-Tab unread dots without racing parent `DocMeta` rollup.
 */
export function planSidebarMarkAllRead(
  unreadItems: ReadonlyArray<{
    id: string;
    latestMessageAt?: number | string | Date | null;
  }>,
  sessionById: ReadonlyMap<string, SessionMeta>,
  childSessionsByParent?: ReadonlyMap<string, readonly SessionMeta[]>,
  nowMs: number = getServerNow()
): SidebarMarkReadTarget[][] {
  const seenRowIds = new Set<string>();
  const chains: SidebarMarkReadTarget[][] = [];

  for (const item of unreadItems) {
    if (!item.id || seenRowIds.has(item.id)) continue;
    seenRowIds.add(item.id);

    const chain: SidebarMarkReadTarget[] = [];
    const meta = sessionById.get(item.id);
    if (meta && isAttachedConversation(meta)) continue;
    const children = childSessionsByParent?.get(item.id);
    if (children) {
      for (const child of children) {
        if (!sessionHasUnreadMessages(child, nowMs)) continue;
        chain.push({
          sessionId: child.id,
          lastMessageAt: resolveSessionReadWatermark(child, nowMs),
        });
      }
    }

    if (meta) {
      if (sessionHasUnreadMessages(meta, nowMs)) {
        chain.push({
          sessionId: meta.id,
          lastMessageAt: resolveSessionReadWatermark(meta, nowMs),
        });
      }
    } else if (chain.length === 0) {
      chain.push({
        sessionId: item.id as SessionId,
        lastMessageAt: parseTimestamp(item.latestMessageAt),
      });
    }

    if (chain.length > 0) {
      chains.push(chain);
    }
  }

  return chains;
}

export type LatestPullRequestInfo = {
  url: string | null;
  number: number | null;
  status: PrDisplayStatus | null;
  ciState: SessionPullRequestCiState | null;
  readiness: SessionPullRequestReadiness | null;
};

// Every sidebar list rebuilds all rows whenever any session changes (a running
// agent updates its meta constantly). Session metas keep their identity while
// unchanged, and this is a pure function of one, so memoize per object.
const latestPullRequestInfoBySession = new WeakMap<SessionMeta, LatestPullRequestInfo>();

export function getLatestPullRequestInfo(session: SessionMeta): LatestPullRequestInfo {
  let info = latestPullRequestInfoBySession.get(session);
  if (!info) {
    info = computeLatestPullRequestInfo(session);
    latestPullRequestInfoBySession.set(session, info);
  }
  return info;
}

function computeLatestPullRequestInfo(session: SessionMeta): LatestPullRequestInfo {
  // The same primary PR the Info Bar describes by default, so a Project group's
  // row and its conversation never name different PRs.
  const view = resolveSessionPrimaryPullRequest(session);
  return {
    url: view?.url ?? null,
    number: view?.number ?? null,
    status: view?.displayStatus ?? null,
    ciState: view?.ci ?? null,
    readiness: view?.readiness ?? null,
  };
}

export function mapSessionMetaToSessionListRow(
  session: SessionMeta,
  defaultTitle: string,
  onlineMachineIds?: ReadonlySet<MachineId>,
  owner?: SessionListRowOwner | null,
  lineChangeScope: LineChangeScope = 'all',
  liveStatus?: SessionStatus | null,
  /**
   * Maps the precise opener to the sidebar row that should host the nesting
   * (see {@link buildSidebarOpenerRowResolver}). Omitted callers keep the
   * precise id, which is correct whenever the opener is already a root.
   */
  resolveOpenerRowId?: (openerSessionId: string | null | undefined) => string | null,
  /** Relation records for the shared parent rule; see {@link buildSidebarParentLookup}. */
  parentLookup?: SidebarParentLookup,
  nowMs: number = getServerNow()
): SessionListRow {
  const title = normalizeString(session.title) || defaultTitle;
  // Align with the info bar (`getSessionGitHubState`): the repository identity
  // lives on `session.project` for current writes (GitHub, GitLab, or local
  // linked remote); legacy top-level `repoFullName` is only a fallback.
  const repoIdentity = resolveSessionRepoIdentity(session.project, session.repoFullName);
  const branchName = normalizeString(session.branchName);
  const rawLatestMessageAt =
    typeof session.lastMessageAt === 'number'
      ? session.lastMessageAt
      : normalizeString(typeof session.lastMessageAt === 'string' ? session.lastMessageAt : '') ||
        session.createdAt;
  const latestMessageAt = rawLatestMessageAt;
  const hasUnreadMessages = sessionHasUnreadMessages(session, nowMs);

  // A session is offline if we have online machine tracking and its machine is not in the set
  const isOffline = onlineMachineIds ? !onlineMachineIds.has(session.machineId) : false;

  const prInfo = getLatestPullRequestInfo(session);
  const diffStats = session.diffStats ?? { allChange: { add: 0, del: 0 } };
  const lineChange = getLineChangeDeltaForScope(diffStats, lineChangeScope);
  const externalHistoryProvider: LocalProjectHistoryProvider | null =
    session.origin === 'external-acp' ? (session.externalHistory?.provider ?? null) : null;

  return {
    sessionId: session.id,
    title,
    // Presentation-only provenance: the Session that created this one (MCP
    // `lody_session_create` / `lody session create` from inside a session).
    // Deliberately NOT parentSessionId — see `lib/session-opened-by-tree.ts`.
    // PRECISE: keeps the exact opener even when that opener is a child Tab with
    // no sidebar row, so navigation back to it stays truthful.
    openedBySessionId: session.openedBySessionId ?? null,
    openerRootSessionId: resolveSidebarOpenerProvenanceRootId(session, resolveOpenerRowId),
    // Sidebar row to nest under: the shared parent rule (`parentConversationId`,
    // `null` detaching, else the opener; Tabs map to owners, archived ancestors
    // are passed over).
    openedByRowSessionId: resolveSidebarLogicalParentRowId(session, parentLookup),
    machineId: session.machineId,
    historyBackend: resolveSessionHistoryBackendKind(session),
    repoFullName: repoIdentity?.fullName ?? null,
    repoProvider: repoIdentity?.provider ?? null,
    repoBaseUrl: repoIdentity?.provider === 'gitlab' ? (repoIdentity.baseUrl ?? null) : null,
    branchName,
    prUrl: prInfo.url,
    prNumber: prInfo.number,
    prStatus: prInfo.status,
    prCiState: prInfo.ciState,
    prReadiness: prInfo.readiness,
    latestMessageAt,
    addedLines: lineChange.add,
    deletedLines: lineChange.del,
    isWorking: liveStatus != null,
    hasUnreadMessages,
    isOffline,
    isWaitingPermission: liveStatus?.type === 'requestPermission',
    hasFailedTurn: hasUnseenFailedLatestTurn(session),
    deliveryStalled: session.autoDelivery?.state === 'stalled',
    isPinned: Boolean(session.isPinned),
    ...(typeof session.snoozedUntil === 'number' && Number.isFinite(session.snoozedUntil)
      ? { snoozedUntil: session.snoozedUntil }
      : {}),
    ...(typeof session.settledAt === 'number' && Number.isFinite(session.settledAt)
      ? { settledAt: session.settledAt }
      : {}),
    lastReadAt: parseTimestamp(session.lastReadAt),
    focusRestoredAt: parseTimestamp(session.focusRestoredAt),
    isWorktree: Boolean(session.isWorktree),
    externalHistoryProvider,
    owner,
    projectGroup: session.projectRun
      ? { id: session.projectRun.id, name: session.projectRun.name }
      : null,
  };
}

/**
 * Aggregate child session status into a parent task list entry.
 * If any child is working/waiting-permission/has-unread, the parent reflects that.
 * `latestMessageAt` is rolled up to the max of the parent and all children, so
 * sidebar sorting and the displayed timestamp reflect activity on any sub-tab.
 */
function aggregateChildStatus(
  session: SessionMeta,
  task: SessionListRow,
  childSessionsByParent: Map<string, SessionMeta[]>,
  liveSessionStatuses?: ReadonlyMap<string, SessionStatus>,
  nowMs: number = getServerNow()
): SessionListRow {
  if (!childSessionsByParent.has(session.id)) return task;

  const activity = getEffectiveSessionActivitySummary(
    session,
    childSessionsByParent,
    liveSessionStatuses,
    nowMs
  );
  const taskLatestMessageAtMs = parseTimestamp(task.latestMessageAt) ?? 0;
  const latestMessageAt =
    activity.latestMessageAt > taskLatestMessageAtMs
      ? activity.latestMessageAt
      : task.latestMessageAt;

  if (
    activity.isWorking === task.isWorking &&
    activity.isWaitingPermission === task.isWaitingPermission &&
    activity.hasUnreadMessages === task.hasUnreadMessages &&
    activity.hasFailedTurn === Boolean(task.hasFailedTurn) &&
    latestMessageAt === task.latestMessageAt
  ) {
    return task;
  }

  return {
    ...task,
    isWorking: activity.isWorking,
    isWaitingPermission: activity.isWaitingPermission,
    hasUnreadMessages: activity.hasUnreadMessages,
    hasFailedTurn: activity.hasFailedTurn,
    latestMessageAt,
  };
}

export function buildSessionListRows(
  sessions: SessionMeta[],
  options: BuildSessionListRowsOptions,
  allSessions?: SessionMeta[]
): SessionListRow[] {
  const {
    scope,
    ownerIds,
    machineIds,
    currentUserId,
    defaultTitle,
    onlineMachineIds,
    members,
    lineChangeScope = 'all',
    liveSessionStatuses,
    nowMs = getServerNow(),
  } = options;

  // Build child session lookup for status aggregation
  const childSessionsByParent = buildChildSessionsByParent(allSessions);
  // `allSessions` is the only place child Tabs are visible, so it is also the
  // only place the opener→row mapping can be resolved.
  const resolveOpenerRowId =
    options.resolveOpenerRowId ?? buildSidebarOpenerRowResolver(allSessions);
  const parentLookup = options.parentLookup ?? buildSidebarParentLookup(allSessions);

  // Build a map of userId to owner info for efficient lookup
  const membersByUserId = new Map<string, SessionListRowOwner>();
  if (members) {
    for (const member of members) {
      if (member.user) {
        membersByUserId.set(member.userId, {
          name: member.user.name,
          image: member.user.image,
        });
      }
    }
  }

  // Owner attribution (the row author avatar + hover-card Author row) is only
  // meaningful on a multi-member workspace: with a single member every task is
  // "always you", so resolving an owner there would just repeat the current user.
  const isMultiMemberWorkspace = membersByUserId.size > 1;

  const getOwner = (userId: string): SessionListRowOwner | null => {
    if (!isMultiMemberWorkspace) return null;
    return membersByUserId.get(userId) ?? null;
  };

  const mapAndAggregate = (
    session: SessionMeta,
    owner?: SessionListRowOwner | null
  ): SessionListRow => {
    const task = mapSessionMetaToSessionListRow(
      session,
      defaultTitle,
      onlineMachineIds,
      owner,
      lineChangeScope,
      liveSessionStatuses?.get(session.id) ?? null,
      resolveOpenerRowId,
      parentLookup,
      nowMs
    );
    return aggregateChildStatus(session, task, childSessionsByParent, liveSessionStatuses, nowMs);
  };

  if (scope === 'my') {
    if (!currentUserId) {
      return [];
    }
    return sessions
      .filter(
        (session) =>
          isSessionInMyScope(session, currentUserId) &&
          isSessionInTaskMachineFilter(session, machineIds ?? null)
      )
      .map((session) => mapAndAggregate(session));
  }

  // For team scope, include owner info
  return sessions
    .filter(
      (session) =>
        isSessionInTaskOwnerFilter(session, ownerIds ?? null) &&
        isSessionInTaskMachineFilter(session, machineIds ?? null)
    )
    .map((session) => mapAndAggregate(session, getOwner(session.userId)));
}

/**
 * Splits Workspace-mode repository rows between machine groups and the
 * cross-machine Repositories section. A row goes where the top of its opener
 * tree runs, so one tree is never split across groups. Order is preserved.
 */
export function partitionRepoSessionsByMachine(
  rows: readonly SessionListRow[],
  machineHasGroup: (machineId: MachineId) => boolean
): { byMachine: Map<MachineId, SessionListRow[]>; rest: SessionListRow[] } {
  const byId = new Map(rows.map((row) => [row.sessionId, row]));
  const treeTop = (row: SessionListRow): SessionListRow => {
    const seen = new Set([row.sessionId]);
    let top = row;
    for (;;) {
      const parentId = resolveSidebarRowParentId(top);
      const parent = parentId ? byId.get(parentId) : undefined;
      if (!parent || seen.has(parent.sessionId)) return top;
      seen.add(parent.sessionId);
      top = parent;
    }
  };
  const byMachine = new Map<MachineId, SessionListRow[]>();
  const rest: SessionListRow[] = [];
  for (const row of rows) {
    const machineId = treeTop(row).machineId;
    if (!machineId || !machineHasGroup(machineId)) {
      rest.push(row);
      continue;
    }
    const list = byMachine.get(machineId);
    if (list) list.push(row);
    else byMachine.set(machineId, [row]);
  }
  return { byMachine, rest };
}

/** The unpinned rows each Workspace-mode sidebar group renders. */
export type WorkspaceSidebarGroups = {
  chatSessions: SessionListRow[];
  repoSessions: SessionListRow[];
  projectGroupSessions: SessionListRow[];
  /** Keyed by `getLocalProjectVisibilityKey`. */
  localProjectSessionsByKey: ReadonlyMap<string, SessionMeta[]>;
};

/**
 * Moves each opened Session into its opener's Workspace group so the tree there
 * can indent it, across Machines and work contexts: a Role dispatched from a
 * Local Project to another Machine lands in Chats or a GitHub group otherwise.
 * Pinned and Updated lists keep their natural membership.
 *
 * Only rendered groups participate: a local project outside
 * `isRenderedLocalProject` neither hosts nor loses rows. A row joining a task
 * group takes that group's grouping fields; a Local Project Session joining one
 * becomes a task row through `toTaskRows`, and a task joining a local project
 * is rendered from its `SessionMeta`.
 */
export function placeWorkspaceSessionsWithOpeners(
  natural: WorkspaceSidebarGroups,
  options: {
    sessions: readonly SessionMeta[];
    isRenderedLocalProject: (projectKey: string) => boolean;
    parentLookup: SidebarParentLookup;
    toTaskRows: (sessions: SessionMeta[]) => SessionListRow[];
    latestMessageAt: (session: SessionMeta) => number;
  }
): WorkspaceSidebarGroups {
  const groupBySessionId = new Map<string, string>();
  const openerRowBySessionId = new Map<string, string | null>();
  const taskGroupFields = new Map<
    string,
    Pick<SessionListRow, 'repoFullName' | 'repoProvider' | 'repoBaseUrl' | 'projectGroup'>
  >();
  const addTask = (task: SessionListRow, groupKey: string) => {
    groupBySessionId.set(task.sessionId, groupKey);
    openerRowBySessionId.set(task.sessionId, resolveSidebarRowParentId(task));
    if (!taskGroupFields.has(groupKey)) {
      taskGroupFields.set(groupKey, {
        repoFullName: task.repoFullName ?? null,
        repoProvider: task.repoProvider ?? null,
        repoBaseUrl: task.repoBaseUrl ?? null,
        projectGroup: task.projectGroup ?? null,
      });
    }
  };
  for (const task of natural.chatSessions) addTask(task, 'chats');
  for (const task of natural.repoSessions)
    addTask(task, `repo:${(task.repoFullName ?? '').trim().toLowerCase()}`);
  for (const task of natural.projectGroupSessions)
    addTask(task, `group:${task.projectGroup?.id ?? ''}`);
  const sessionById = new Map<string, SessionMeta>();
  for (const [projectKey, sessionsForProject] of natural.localProjectSessionsByKey) {
    if (!options.isRenderedLocalProject(projectKey)) continue;
    for (const session of sessionsForProject) {
      groupBySessionId.set(session.id, `local:${projectKey}`);
      openerRowBySessionId.set(
        session.id,
        resolveSidebarLogicalParentRowId(session, options.parentLookup)
      );
      sessionById.set(session.id, session);
    }
  }
  const moved = placeOpenedSessionsWithOpeners(groupBySessionId, (id) =>
    openerRowBySessionId.get(id)
  );
  if (moved.size === 0) return natural;

  for (const session of options.sessions) {
    if (moved.has(session.id) && !sessionById.has(session.id)) sessionById.set(session.id, session);
  }
  const stays = (id: string) => !moved.has(id);
  const taskById = new Map(
    [...natural.chatSessions, ...natural.repoSessions, ...natural.projectGroupSessions].map(
      (task) => [task.sessionId, task]
    )
  );
  const localSessionsToRow = [...moved.entries()]
    .filter(([id, target]) => !target.startsWith('local:') && !taskById.has(id))
    .flatMap(([id]) => sessionById.get(id) ?? []);
  for (const row of options.toTaskRows(localSessionsToRow)) taskById.set(row.sessionId, row);
  const joining = (inGroup: (target: string) => boolean) =>
    [...moved.entries()].flatMap(([id, target]) => {
      const task = inGroup(target) ? taskById.get(id) : undefined;
      const fields = taskGroupFields.get(target);
      return task && fields ? [{ ...task, ...fields }] : [];
    });

  const localProjectSessionsByKey = new Map<string, SessionMeta[]>();
  for (const [projectKey, sessionsForProject] of natural.localProjectSessionsByKey) {
    localProjectSessionsByKey.set(
      projectKey,
      sessionsForProject.filter((session) => stays(session.id))
    );
  }
  for (const [id, target] of moved) {
    if (!target.startsWith('local:')) continue;
    const session = sessionById.get(id);
    const list = localProjectSessionsByKey.get(target.slice('local:'.length));
    if (session && list) list.push(session);
  }
  for (const list of localProjectSessionsByKey.values()) {
    list.sort((a, b) => options.latestMessageAt(b) - options.latestMessageAt(a));
  }
  return {
    chatSessions: [
      ...natural.chatSessions.filter((task) => stays(task.sessionId)),
      ...joining((target) => target === 'chats'),
    ],
    repoSessions: [
      ...natural.repoSessions.filter((task) => stays(task.sessionId)),
      ...joining((target) => target.startsWith('repo:')),
    ],
    projectGroupSessions: [
      ...natural.projectGroupSessions.filter((task) => stays(task.sessionId)),
      ...joining((target) => target.startsWith('group:')),
    ],
    localProjectSessionsByKey,
  };
}
