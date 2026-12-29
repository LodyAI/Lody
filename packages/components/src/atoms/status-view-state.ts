import { atom, type createStore } from 'jotai';
import {
  buildStatusViewLayout,
  findFreshSessionPresenceState,
  statusViewFollowers,
  statusViewSessionsFromMetas,
  statusViewVisibleChildIds,
  type LodyPresenceStateMap,
  type PinSection,
  type SessionId,
  type SessionMeta,
  type StatusViewSession,
  type StatusViewState,
  type WorkspaceId,
} from '@lody/shared';

type JotaiStore = ReturnType<typeof createStore>;

export type ActiveStatusViewStateSource = {
  workspaceId: WorkspaceId;
  getState: () => StatusViewState;
};

const activeStatusViewStateSourcesAtom = atom<ActiveStatusViewStateSource[]>([]);

/**
 * Registers the mounted Status view list (desktop sidebar or mobile list) so
 * Settle and Snooze confirmations and write planning target only the
 * sub-conversations currently visible under a row in the same partition.
 */
export function registerActiveStatusViewStateSource(
  store: Pick<JotaiStore, 'get' | 'set'>,
  source: ActiveStatusViewStateSource
): () => void {
  store.set(activeStatusViewStateSourcesAtom, [
    ...store.get(activeStatusViewStateSourcesAtom),
    source,
  ]);
  return () => {
    store.set(
      activeStatusViewStateSourcesAtom,
      store.get(activeStatusViewStateSourcesAtom).filter((entry) => entry !== source)
    );
  };
}

/** Reads the latest mounted Status view state for `workspaceId`, if any. */
export function readActiveStatusViewState(
  store: Pick<JotaiStore, 'get'>,
  workspaceId: WorkspaceId
): StatusViewState | null {
  const sources = store.get(activeStatusViewStateSourcesAtom);
  for (let index = sources.length - 1; index >= 0; index -= 1) {
    const source = sources[index];
    if (source && source.workspaceId === workspaceId) return source.getState();
  }
  return null;
}

function syntheticSectionsFor(sessions: readonly StatusViewSession[]): PinSection[] {
  const seen = new Set<string>();
  const sections: PinSection[] = [];
  for (const session of sessions) {
    if (!session.isPinned || !session.pinSectionId || seen.has(session.pinSectionId)) continue;
    seen.add(session.pinSectionId);
    sections.push({ id: session.pinSectionId, name: session.pinSectionId, orderKey: '80' });
  }
  return sections;
}

/**
 * Converts metadata targets to Status view sessions enriched with live presence
 * and contained-Tab rollups (activity, working, permission waiting). Used when
 * no Status view list is mounted (headless flows, pop-out views, tests).
 */
export function buildStatusViewSessionsWithPresence(
  metas: readonly SessionMeta[],
  presenceStates: LodyPresenceStateMap,
  presenceNowMs: number,
  options: { keepArchivedId?: string } = {}
): StatusViewSession[] {
  const byId = new Map<string, SessionMeta>(metas.map((meta) => [meta.id, meta]));
  const ownerOf = (meta: SessionMeta): string => {
    let cursor: SessionMeta | undefined = meta;
    const seen = new Set<string>();
    while (cursor?.parentSessionId && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      const parent = byId.get(cursor.parentSessionId);
      if (!parent) return cursor.parentSessionId;
      cursor = parent;
    }
    return cursor?.id ?? meta.id;
  };

  const workingOwners = new Set<string>();
  const waitingOwners = new Set<string>();
  const tabActivityByOwner = new Map<string, number>();

  for (const meta of metas) {
    const ownerId = meta.parentSessionId ? ownerOf(meta) : meta.id;
    const status = findFreshSessionPresenceState(presenceStates, meta.id, presenceNowMs)?.status;
    if (status != null) {
      workingOwners.add(ownerId);
      if (status.type === 'requestPermission') waitingOwners.add(ownerId);
    }
    if (meta.parentSessionId && meta.isArchived !== true) {
      const msgAt =
        typeof meta.lastMessageAt === 'number' && Number.isFinite(meta.lastMessageAt)
          ? meta.lastMessageAt
          : Date.parse(meta.createdAt ?? '') || 0;
      if (msgAt > (tabActivityByOwner.get(ownerId) ?? 0)) {
        tabActivityByOwner.set(ownerId, msgAt);
      }
    }
  }

  return statusViewSessionsFromMetas(metas, options).map((session) => {
    const tabAt = tabActivityByOwner.get(session.id) ?? 0;
    const activityAt = Math.max(session.activityAt ?? session.lastMessageAt ?? 0, tabAt);
    return {
      ...session,
      activityAt,
      isWorking: workingOwners.has(session.id),
      isWaitingPermission: waitingOwners.has(session.id),
    };
  });
}

/**
 * Counts visible sub-conversations under `sessionId` in the same Status view
 * partition (and how many of them are currently working) for Settle / Snooze.
 * Those that follow the conversation into Later need no question there.
 */
export function summarizeVisibleOpenedSubConversations(
  sessionId: SessionId,
  nowMs: number,
  options: {
    visibleState?: StatusViewState | null;
    targets?: readonly SessionMeta[];
    presenceStates: LodyPresenceStateMap;
    presenceNowMs: number;
    action: 'settle' | 'snooze';
  }
): { count: number; workingCount: number } {
  const { visibleState, targets, presenceStates, presenceNowMs, action } = options;
  const askedAbout = (sessions: readonly StatusViewSession[], childIds: string[]) => {
    if (action === 'settle') return childIds;
    const { carried } = statusViewFollowers(sessions, nowMs);
    return childIds.filter((id) => !carried.has(id));
  };
  if (visibleState && visibleState.sessions.some((session) => session.id === sessionId)) {
    const layout = buildStatusViewLayout({ ...visibleState, nowMs });
    const childIds = askedAbout(
      visibleState.sessions,
      statusViewVisibleChildIds(layout, sessionId)
    );
    if (childIds.length === 0) return { count: 0, workingCount: 0 };
    const byId = new Map(visibleState.sessions.map((session) => [session.id, session]));
    const workingCount = childIds.filter((id) => {
      const session = byId.get(id);
      return (
        session?.isWorking === true ||
        findFreshSessionPresenceState(presenceStates, id as SessionId, presenceNowMs)?.status !=
          null
      );
    }).length;
    return { count: childIds.length, workingCount };
  }
  if (!targets || targets.length === 0) return { count: 0, workingCount: 0 };
  const sessions = buildStatusViewSessionsWithPresence(targets, presenceStates, presenceNowMs, {
    keepArchivedId: sessionId,
  });
  const layout = buildStatusViewLayout({
    sessions,
    sections: syntheticSectionsFor(sessions),
    sectionsLoaded: true,
    canManageSections: true,
    nowMs,
  });
  const childIds = askedAbout(sessions, statusViewVisibleChildIds(layout, sessionId));
  if (childIds.length === 0) return { count: 0, workingCount: 0 };
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const workingCount = childIds.filter((id) => byId.get(id)?.isWorking === true).length;
  return { count: childIds.length, workingCount };
}
