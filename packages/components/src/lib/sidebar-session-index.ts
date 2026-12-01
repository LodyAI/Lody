import {
  getSessionRoomId,
  isLoroRepoDocDeleted,
  isSessionDocRoomId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { withDerivedDocMetaId } from './doc-meta-room';

export const SIDEBAR_SESSION_INDEX_PREFIX = 'lody:sidebar-session-index:v1:';
export const SIDEBAR_SESSION_PAGE_SIZE = 20;
const MAX_CANDIDATES = 200;

function indexKey(runtime: WorkspaceRuntime): string | null {
  return runtime.contentMode === 'plaintext' && runtime.accountId
    ? SIDEBAR_SESSION_INDEX_PREFIX + JSON.stringify([runtime.accountId, runtime.workspaceId])
    : null;
}

export function readSidebarSessionIndex(runtime: WorkspaceRuntime): SessionId[] {
  const key = indexKey(runtime);
  if (!key) return [];
  try {
    const value = localStorage.getItem(key);
    if (!value || value.length > MAX_CANDIDATES * 132) return [];
    const cached = JSON.parse(value) as unknown;
    if (!Array.isArray(cached)) return [];
    const ids = new Set<SessionId>();
    for (const id of cached.slice(0, MAX_CANDIDATES)) {
      if (typeof id === 'string' && id.length > 0 && id.length <= 128) ids.add(id as SessionId);
    }
    return [...ids];
  } catch {
    return [];
  }
}

export function saveSidebarSessionIndex(
  runtime: WorkspaceRuntime,
  sessions: readonly SessionMeta[],
  activityAt: (session: SessionMeta) => number
) {
  const key = indexKey(runtime);
  if (!key) return;
  const candidates = sessions
    .filter(
      (session) =>
        !session.isArchived &&
        !session.parentSessionId &&
        session.id?.length > 0 &&
        session.id.length <= 128
    )
    .map((session) => ({
      id: session.id,
      pinned: Boolean(session.isPinned),
      activityAt: activityAt(session),
    }));
  candidates.sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) || b.activityAt - a.activityAt || a.id.localeCompare(b.id)
  );
  const ids = candidates.slice(0, MAX_CANDIDATES).map(({ id }) => id);
  try {
    const value = JSON.stringify(ids);
    if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
  } catch {
    // The index is rebuildable and optional.
  }
}

/** Stored IDs are hints. Read the current doc, including its existence state. */
export async function readSidebarSession(
  runtime: WorkspaceRuntime,
  id: SessionId
): Promise<SessionMeta | undefined> {
  const roomId = getSessionRoomId(id);
  if (!isSessionDocRoomId(roomId)) return;
  const entry = await runtime.repo.getDocMeta(roomId);
  if (!entry || isLoroRepoDocDeleted(entry) || Object.keys(entry.meta).length === 0) return;
  const meta = withDerivedDocMetaId(roomId, entry.meta) as SessionMeta;
  if (meta.id === id && !meta.isArchived && !meta.parentSessionId) return meta;
}
